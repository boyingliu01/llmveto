// @no-test-required: 单元测试在 tests/unit/gateway/block-history.test.ts
/**
 * REQ-ESC-003：同 body 重试窗口（进程内 LRU，不落盘、重启清空）。
 *
 * `seen(sha)` 一次调用同时回答"此前是否见过"与"记录/刷新本次"——首见返回 false，
 * 窗口内再见返回 true。TTL 从最近一次出现起算；超过 max 时淘汰最久未出现的项。
 */
export interface BlockHistoryOptions {
  readonly max?: number;
  readonly ttlMs?: number;
  readonly now?: () => number;
}

export class BlockHistory {
  private readonly max: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  /** Map 迭代顺序 = 插入顺序，最旧在前；命中时 delete+set 更新为最新（LRU）。 */
  private readonly seenAt = new Map<string, number>();

  constructor(opts: BlockHistoryOptions = {}) {
    this.max = opts.max ?? 1024;
    this.ttlMs = opts.ttlMs ?? 600_000;
    this.now = opts.now ?? Date.now;
  }

  seen(sha: string): boolean {
    const now = this.now();
    this.prune(now);
    const prior = this.seenAt.get(sha);
    if (prior !== undefined) {
      this.seenAt.delete(sha);
      this.seenAt.set(sha, now);
      return true;
    }
    this.seenAt.set(sha, now);
    this.evict();
    return false;
  }

  private prune(now: number): void {
    for (const [sha, ts] of this.seenAt) {
      if (now - ts >= this.ttlMs) this.seenAt.delete(sha);
    }
  }

  private evict(): void {
    while (this.seenAt.size > this.max) {
      const oldest = this.seenAt.keys().next();
      if (oldest.done) return;
      this.seenAt.delete(oldest.value);
    }
  }
}
