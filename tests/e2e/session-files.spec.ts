// File transfer between two real instances: an upload picked in the viewer, a download from the
// host's file browser, a transfer cancelled half way and one cut by the host revoking the permission.
// Files are compared by SHA-256 on disk; a cancelled transfer must leave nothing behind.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test, expect } from './fixtures.ts';
import { expectSessionAlive, sha256File, startSessionPair } from './helpers/index.ts';

const MIB = 1024 * 1024;
const listing = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).sort() : []);

test('files: upload, download, cancel and permission revoked, checked on disk', async ({ stage }, testInfo) => {
  test.setTimeout(240_000);
  const pair = await startSessionPair(stage, testInfo);
  const { a, b, viewerPage, indicator, downloadsA, downloadsB, homeA } = pair;
  const root = viewerPage.getByTestId('viewer-root');
  const transfers = viewerPage.getByTestId('viewer-transfer');

  // files the two people have: one on B to send, one in A's home to fetch, one large one to interrupt
  const outbox = testInfo.outputPath('outbox');
  mkdirSync(outbox, { recursive: true });
  const upload = path.join(outbox, 'informe anual ñ.bin');
  writeFileSync(upload, randomBytes(3 * MIB + 4321));
  const remoteName = 'fotos del viaje.bin';
  writeFileSync(path.join(homeA, remoteName), randomBytes(2 * MIB + 77));
  mkdirSync(path.join(homeA, 'Documentos'));
  writeFileSync(path.join(homeA, 'Documentos', 'nota.txt'), 'hola');
  const big = path.join(outbox, 'copia grande.bin');
  execFileSync('truncate', ['-s', String(600 * MIB), big]); // sparse: 600 MiB without using disk
  const pick = (files: string[]) => writeFileSync(path.join(b.userDataDir, 'e2e-pick.json'), JSON.stringify(files));

  // ── 1. upload B -> A ──
  await viewerPage.getByTestId('viewer-tb-folder').click();
  await expect(viewerPage.getByTestId('viewer-files')).toBeVisible();
  pick([upload]);
  await viewerPage.getByTestId('viewer-files-pick').click();
  await expect(transfers).toHaveCount(1);
  await expect(transfers.first()).toHaveAttribute('data-direction', 'upload');
  await expect(transfers.first(), pair.dump()).toHaveAttribute('data-status', 'done', { timeout: 60_000 });
  const received = path.join(downloadsA, path.basename(upload));
  expect(listing(downloadsA)).toEqual([path.basename(upload)]);
  expect(statSync(received).size).toBe(statSync(upload).size);
  expect(await sha256File(received)).toBe(await sha256File(upload));

  // the same file again never overwrites: it gets a new name
  await viewerPage.getByTestId('viewer-files-pick').click();
  await expect(transfers).toHaveCount(2);
  await expect(transfers.nth(0)).toHaveAttribute('data-status', 'done', { timeout: 60_000 });
  await expect(transfers.nth(1)).toHaveAttribute('data-status', 'done', { timeout: 60_000 });
  expect(listing(downloadsA)).toEqual(['informe anual ñ (1).bin', 'informe anual ñ.bin']);
  expect(await sha256File(path.join(downloadsA, 'informe anual ñ (1).bin'))).toBe(await sha256File(upload));

  // ── 2. download A -> B from the remote file browser ──
  await viewerPage.getByTestId('viewer-files-tab-remote').click();
  const entries = viewerPage.getByTestId('viewer-remote-entry');
  await expect(entries.filter({ hasText: remoteName })).toHaveCount(1, { timeout: 15_000 });
  // directories first; the listing is A's home directory
  await expect(entries.first()).toHaveAttribute('data-kind', 'dir');
  await expect(entries.filter({ hasText: 'Documentos' })).toHaveCount(1);
  await entries.filter({ hasText: 'Documentos' }).click();
  await expect(entries.filter({ hasText: 'nota.txt' })).toHaveCount(1, { timeout: 15_000 });
  await viewerPage.getByRole('button', { name: 'Subir un nivel' }).click().catch(async () => {
    // the "up" button is the first one of the navigation row whatever its label
    await viewerPage.locator('.fsnav button').first().click();
  });
  await expect(entries.filter({ hasText: remoteName })).toHaveCount(1, { timeout: 15_000 });
  await entries.filter({ hasText: remoteName }).click();
  await viewerPage.getByTestId('viewer-files-tab-transfers').click();
  const download = viewerPage.locator('[data-testid="viewer-transfer"][data-direction="download"]');
  await expect(download).toHaveCount(1);
  await expect(download, pair.dump()).toHaveAttribute('data-status', 'done', { timeout: 60_000 });
  expect(listing(downloadsB)).toEqual([remoteName]);
  expect(await sha256File(path.join(downloadsB, remoteName))).toBe(await sha256File(path.join(homeA, remoteName)));
  await expectSessionAlive(pair);

  // ── 3. a transfer cancelled half way leaves no .part (and no file) on the receiver ──
  const partsOnA = () => listing(downloadsA).filter((name) => name.endsWith('.part'));
  pick([big]);
  await viewerPage.getByTestId('viewer-files-pick').click();
  const bigRow = viewerPage.locator('[data-testid="viewer-transfer"][data-direction="upload"]').filter({ hasText: 'copia grande.bin' });
  await expect(bigRow).toHaveAttribute('data-status', 'active', { timeout: 30_000 });
  // bytes are really arriving in A's partial file
  await expect.poll(() => partsOnA().length, { timeout: 15_000 }).toBe(1);
  await expect.poll(() => statSync(path.join(downloadsA, partsOnA()[0]!)).size, { timeout: 15_000 }).toBeGreaterThan(MIB);
  await bigRow.getByRole('button').first().click(); // Cancelar
  await expect(bigRow).toHaveAttribute('data-status', 'cancelled', { timeout: 10_000 });
  await expect.poll(() => listing(downloadsA), { timeout: 10_000 }).toEqual(['informe anual ñ (1).bin', 'informe anual ñ.bin']);

  // ── 4. the host user revokes "files" during a transfer: it stops, nothing stays, the viewer is told ──
  await viewerPage.getByTestId('viewer-files-pick').click();
  const rows = viewerPage.locator('[data-testid="viewer-transfer"][data-direction="upload"]').filter({ hasText: 'copia grande.bin' });
  await expect(rows).toHaveCount(2);
  // the newest transfer is the first row
  await expect(rows.first()).toHaveAttribute('data-status', 'active', { timeout: 30_000 });
  await expect.poll(() => partsOnA().length, { timeout: 15_000 }).toBe(1);
  const filesToggle = indicator.locator('[data-perm="files"]');
  await expect(filesToggle).toHaveAttribute('aria-pressed', 'true');
  await filesToggle.click();
  await expect(filesToggle).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(() => listing(downloadsA), { timeout: 10_000 }).toEqual(['informe anual ñ (1).bin', 'informe anual ñ.bin']);
  // the viewer's files panel closes and its button is disabled; the transfer is over there too
  await expect(viewerPage.getByTestId('viewer-tb-folder')).toHaveAttribute('aria-disabled', 'true', { timeout: 10_000 });
  await expect(viewerPage.getByTestId('viewer-files')).toHaveCount(0);
  // granted again: the interrupted transfer is shown as such, and a new one works
  await filesToggle.click();
  await expect(filesToggle).toHaveAttribute('aria-pressed', 'true');
  await expect(viewerPage.getByTestId('viewer-tb-folder')).not.toHaveAttribute('aria-disabled', 'true', { timeout: 10_000 });
  await viewerPage.getByTestId('viewer-tb-folder').click();
  await expect(rows).toHaveCount(2);
  expect(['failed', 'cancelled']).toContain(await rows.first().getAttribute('data-status'));
  pick([upload]);
  await viewerPage.getByTestId('viewer-files-pick').click();
  await expect(transfers.first()).toHaveAttribute('data-status', 'done', { timeout: 60_000 });
  expect(listing(downloadsA)).toEqual(['informe anual ñ (1).bin', 'informe anual ñ (2).bin', 'informe anual ñ.bin']);
  // the session itself goes on
  await expect(root).toHaveAttribute('data-phase', 'connected');
  await expectSessionAlive(pair);
  expect(a.logs.concat(b.logs).filter((line) => /renderer-error|renderer-crash/.test(line))).toEqual([]);
});
