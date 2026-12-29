// Token-bucket rate limiting (monotonic clock, O(1) per decision, bounded memory).
import { performance } from 'node:perf_hooks';

export interface BucketOptions {
  /** burst size */
  capacity: number;
  /** sustained rate */
  refillPerSec: number;
}

export class TokenBucket {
  private tokens: number;
  private last: number;
  private readonly capacity: number;
  private readonly refillPerMs: number;

  constructor(opts: BucketOptions, now: number = performance.now()) {
    if (!(opts.capacity > 0) || !(opts.refillPerSec >= 0)) throw new RangeError('bad bucket options');
    this.capacity = opts.capacity;
    this.refillPerMs = opts.refillPerSec / 1000;
    this.tokens = opts.capacity;
    this.last = now;
  }

  private refill(now: number): void {
    if (now > this.last) {
      this.tokens = Math.min(this.capacity, this.tokens + (now - this.last) * this.refillPerMs);
      this.last = now;
    }
  }

  /** Takes `cost` tokens when available. Never goes negative, so a flood cannot build up "debt". */
  tryRemove(cost = 1, now: number = performance.now()): boolean {
    this.refill(now);
    if (this.tokens < cost) return false;
    this.tokens -= cost;
    return true;
  }

  /** Milliseconds until `cost` tokens are available (0 = now, Infinity = never). */
  retryAfterMs(cost = 1, now: number = performance.now()): number {
    this.refill(now);
    if (this.tokens >= cost) return 0;
    if (this.refillPerMs === 0 || cost > this.capacity) return Infinity;
    return Math.ceil((cost - this.tokens) / this.refillPerMs);
  }

  /** A full bucket carries no state worth keeping: it can be dropped from a map. */
  isFull(now: number = performance.now()): boolean {
    this.refill(now);
    return this.tokens >= this.capacity;
  }
}

/** One bucket per key (IP address, device id, ...), with a hard cap on the number of keys. */
export class KeyedRateLimiter {
  private readonly buckets = new Map<string, TokenBucket>();
  private readonly opts: BucketOptions;
  private readonly maxKeys: number;
  private readonly now: () => number;

  constructor(opts: BucketOptions & { maxKeys?: number; now?: () => number }) {
    this.opts = { capacity: opts.capacity, refillPerSec: opts.refillPerSec };
    this.maxKeys = opts.maxKeys ?? 100_000;
    this.now = opts.now ?? (() => performance.now());
  }

  tryRemove(key: string, cost = 1): boolean {
    const now = this.now();
    let b = this.buckets.get(key);
    if (!b) {
      if (this.buckets.size >= this.maxKeys) this.evict(now);
      b = new TokenBucket(this.opts, now);
      this.buckets.set(key, b);
    }
    return b.tryRemove(cost, now);
  }

  retryAfterMs(key: string, cost = 1): number {
    const b = this.buckets.get(key);
    return b ? b.retryAfterMs(cost, this.now()) : 0;
  }

  /** Call periodically (e.g. every minute): forgets every key whose bucket has refilled completely. */
  sweep(): number {
    const now = this.now();
    let removed = 0;
    for (const [k, b] of this.buckets) {
      if (b.isFull(now)) {
        this.buckets.delete(k);
        removed++;
      }
    }
    return removed;
  }

  get size(): number {
    return this.buckets.size;
  }

  private evict(now: number): void {
    for (const [k, b] of this.buckets) if (b.isFull(now)) this.buckets.delete(k);
    // Still full (a flood from very many addresses): drop the oldest 10 % (Map keeps insertion order).
    if (this.buckets.size >= this.maxKeys) {
      let n = Math.ceil(this.maxKeys / 10);
      for (const k of this.buckets.keys()) {
        this.buckets.delete(k);
        if (--n <= 0) break;
      }
    }
  }
}
