import type { PostgresStore } from '../storage/postgres.js';
import type { IUsageStore } from '../storage/interfaces.js';

interface UsageEntry {
  keyId: string;
  provider: string;
  status: string;
  errorCode?: string;
}

export class UsageRecorder {
  private postgres: PostgresStore;
  private usageStore: IUsageStore | null;
  private buffer: UsageEntry[] = [];
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private maxBufferSize: number;
  private flushIntervalMs: number;
  private flushing = false;

  constructor(
    postgres: PostgresStore,
    usageStore: IUsageStore | null,
    opts?: { maxBufferSize?: number; flushIntervalMs?: number }
  ) {
    this.postgres = postgres;
    this.usageStore = usageStore;
    this.maxBufferSize = opts?.maxBufferSize ?? 100;
    this.flushIntervalMs = opts?.flushIntervalMs ?? 5_000;
    this.startFlushTimer();
  }

  /** Record a usage event (non-blocking, batched) */
  record(entry: UsageEntry): void {
    this.buffer.push(entry);
    // Also record in usage store for least-used strategy
    if (this.usageStore) {
      this.usageStore.recordUsage(entry.keyId).catch(() => {});
    }
    if (this.buffer.length >= this.maxBufferSize) {
      this.flush().catch(() => {});
    }
  }

  /** Flush buffered entries to Postgres */
  async flush(): Promise<void> {
    if (this.buffer.length === 0 || this.flushing) return;
    this.flushing = true;
    const batch = this.buffer.splice(0);
    try {
      await this.postgres.insertUsageLogs(batch);
    } catch {
      // Put entries back on failure for retry
      this.buffer.unshift(...batch);
    } finally {
      this.flushing = false;
    }
  }

  private startFlushTimer(): void {
    this.flushTimer = setInterval(() => {
      this.flush().catch(() => {});
    }, this.flushIntervalMs);
    // Don't keep the process alive for the flush timer
    if (this.flushTimer.unref) {
      this.flushTimer.unref();
    }
  }

  async shutdown(): Promise<void> {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    // Wait for any in-progress flush, then do final flush
    const maxWait = 10;
    let waited = 0;
    while (this.flushing && waited < maxWait) {
      await new Promise<void>((resolve) => { const t = setTimeout(() => { clearTimeout(t); resolve(); }, 50); });
      waited++;
    }
    await this.flush();
  }
}
