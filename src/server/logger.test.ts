import { describe, expect, it } from 'vitest';
import { createJsonLogger } from './logger';

describe('JSON logger', () => {
  it('writes one JSON object per line with time, level and msg; respects the threshold', () => {
    const lines: string[] = [];
    const log = createJsonLogger({ level: 'info', write: (l) => lines.push(l), wallClock: () => Date.UTC(2030, 0, 2, 3, 4, 5) });
    log('debug', 'hidden');
    log('info', 'listening', { port: 42562, publicNames: ['a.example'] });
    log('error', 'boom', { detail: 'x' });
    expect(lines.map((l) => JSON.parse(l))).toEqual([
      { time: '2030-01-02T03:04:05.000Z', level: 'info', msg: 'listening', port: 42562, publicNames: ['a.example'] },
      { time: '2030-01-02T03:04:05.000Z', level: 'error', msg: 'boom', detail: 'x' },
    ]);
    expect(lines.every((l) => !l.includes('\n'))).toBe(true);

    const silent: string[] = [];
    createJsonLogger({ level: 'silent', write: (l) => silent.push(l) })('error', 'nothing');
    expect(silent).toEqual([]);
  });

  it('never emits fields that could carry message contents or key material, and cannot be made to overwrite time/level/msg', () => {
    const lines: string[] = [];
    const log = createJsonLogger({ level: 'debug', write: (l) => lines.push(l) });
    log('info', 'relay', { from: '123456789', bytes: 10, payload: 'SECRET', sig: 'SECRET', pub: 'SECRET', fromPub: 'SECRET', credential: 'SECRET', secret: 'SECRET', serverNonce: 'SECRET', sdp: 'SECRET', data: 'SECRET', msg: 'SECRET', level: 'SECRET', time: 'SECRET', gone: undefined });
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('SECRET');
    expect(JSON.parse(lines[0]!)).toMatchObject({ level: 'info', msg: 'relay', from: '123456789', bytes: 10 });
  });

  it('bounds the volume per event name and reports how many lines were dropped; errors are never dropped', () => {
    const lines: string[] = [];
    let now = 0;
    const log = createJsonLogger({ level: 'debug', write: (l) => lines.push(l), monotonic: () => now, burst: 3, perSec: 1 });
    for (let i = 0; i < 100; i++) log('info', 'bad message', { i });
    for (let i = 0; i < 5; i++) log('info', 'other event');
    for (let i = 0; i < 10; i++) log('error', 'handler failed');
    const parsed = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(parsed.filter((e) => e.msg === 'bad message')).toHaveLength(3);
    expect(parsed.filter((e) => e.msg === 'other event')).toHaveLength(3); // independent budget
    expect(parsed.filter((e) => e.msg === 'handler failed')).toHaveLength(10);
    now = 1000;
    log('info', 'bad message', { i: 100 });
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({ msg: 'bad message', i: 100, suppressed: 97 });
  });
});
