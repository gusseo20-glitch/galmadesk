// Test helper (not part of the server bundle): a WebSocket client that speaks protocol v1 and
// records every frame the server sends, checking each one against the shared schema.
import { randomBytes } from 'node:crypto';
import WebSocket from 'ws';
import { b64u, fromB64u } from '@core/encoding';
import { sign, type DeviceIdentity } from '@core/identity';
import { ServerToClientSchema } from '@shared/protocol';
import { registrationMessage } from './server';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Msg = Record<string, any>;

export const newSid = (): string => b64u(randomBytes(16));

export class TestClient {
  readonly ws: WebSocket;
  readonly inbox: Msg[] = [];
  /** Frames from the server that do not parse with the shared schema (must stay empty). */
  readonly invalid: Msg[] = [];
  /** Resolves with the close code; never rejects. */
  readonly closed: Promise<{ code: number; reason: string }>;
  /** Resolves 'open' or the handshake error text (e.g. "Unexpected server response: 429"). */
  readonly opened: Promise<string>;
  private waiters: { pred: (m: Msg) => boolean; resolve: (m: Msg) => void }[] = [];

  constructor(url: string, opts: WebSocket.ClientOptions = {}, track?: WebSocket[]) {
    this.ws = new WebSocket(url, { perMessageDeflate: false, ...opts });
    track?.push(this.ws);
    this.ws.on('message', (data) => {
      const m = JSON.parse(data.toString()) as Msg;
      if (!ServerToClientSchema.safeParse(m).success) this.invalid.push(m);
      const i = this.waiters.findIndex((w) => w.pred(m));
      if (i >= 0) this.waiters.splice(i, 1)[0]!.resolve(m);
      else this.inbox.push(m);
    });
    this.opened = new Promise((resolve) => {
      this.ws.on('open', () => resolve('open'));
      this.ws.on('error', (error) => resolve(error.message));
    });
    this.closed = new Promise((resolve) => this.ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() })));
  }

  next(pred: (m: Msg) => boolean = () => true, timeoutMs = 3000): Promise<Msg> {
    const i = this.inbox.findIndex(pred);
    if (i >= 0) return Promise.resolve(this.inbox.splice(i, 1)[0]!);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout waiting for message')), timeoutMs);
      this.waiters.push({ pred, resolve: (m) => { clearTimeout(timer); resolve(m); } });
    });
  }

  send(m: Msg): void {
    this.ws.send(JSON.stringify(m));
  }

  /** Round trip that proves the server processed everything sent before it. */
  async sync(): Promise<void> {
    this.send({ t: 'ping' });
    await this.next((m) => m.t === 'pong');
  }

  /** `signedName`: what the signature covers when it differs from the claimed `serverName`. */
  async register(identity: DeviceIdentity, serverName: string, over: Msg = {}, signedName = serverName): Promise<Msg> {
    const hello = await this.next((m) => m.t === 'hello');
    const sig = sign(identity.privateKey, registrationMessage(signedName, fromB64u(hello.serverNonce, 32), identity.publicKey));
    this.send({ t: 'register', v: 1, pub: b64u(identity.publicKey), serverName, sig: b64u(sig), appVersion: '0.1.0', platform: 'linux', ...over });
    return this.next((m) => m.t === 'registered' || m.t === 'error');
  }
}
