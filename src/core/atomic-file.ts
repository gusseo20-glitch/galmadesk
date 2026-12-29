// Crash-safe file replacement: write temp file -> fsync -> rename -> fsync directory.
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { open, rename, unlink } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { dirname } from 'node:path';

export interface AtomicWriteOptions {
  /** permission bits of the new file (POSIX only; ignored by Windows). Default 0o600. */
  mode?: number;
  /** fsync file and directory (default true). Disable only for tests / benchmarks. */
  fsync?: boolean;
}

function tmpName(path: string): string {
  return `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
}

export async function writeFileAtomic(path: string, data: string | Uint8Array, opts: AtomicWriteOptions = {}): Promise<void> {
  const mode = opts.mode ?? 0o600;
  const doSync = opts.fsync ?? true;
  const tmp = tmpName(path);
  // 'wx' = O_CREAT|O_EXCL: never follows a pre-existing symlink / file planted at the temp path.
  const fh = await open(tmp, 'wx', mode);
  try {
    await fh.writeFile(data);
    if (doSync) await fh.sync();
  } catch (err) {
    await fh.close().catch(() => {});
    await unlink(tmp).catch(() => {});
    throw err;
  }
  await fh.close();
  try {
    await rename(tmp, path); // atomic on POSIX; on Windows libuv uses MoveFileExW(MOVEFILE_REPLACE_EXISTING)
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
  if (doSync) await fsyncDir(dirname(path));
}

export function writeFileAtomicSync(path: string, data: string | Uint8Array, opts: AtomicWriteOptions = {}): void {
  const mode = opts.mode ?? 0o600;
  const doSync = opts.fsync ?? true;
  const tmp = tmpName(path);
  const fd = openSync(tmp, 'wx', mode);
  try {
    const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    let off = 0;
    while (off < buf.byteLength) off += writeSync(fd, buf, off, buf.byteLength - off);
    if (doSync) fsyncSync(fd);
  } catch (err) {
    closeSync(fd);
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
  closeSync(fd);
  try {
    renameSync(tmp, path);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
  if (doSync) {
    try {
      const dfd = openSync(dirname(path), 'r');
      try { fsyncSync(dfd); } finally { closeSync(dfd); }
    } catch { /* directories cannot be opened/fsynced on Windows */ }
  }
}

async function fsyncDir(dir: string): Promise<void> {
  try {
    const dh = await open(dir, 'r');
    try { await dh.sync(); } finally { await dh.close(); }
  } catch { /* not supported on Windows: ignore */ }
}

export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}
