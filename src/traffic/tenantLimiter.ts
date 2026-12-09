/** Tracks active in-flight request counts per verified tenant in memory. */
export class TenantConcurrencyLimiter {
  private readonly activeCounts = new Map<string, number>();

  tryAcquire(tenantId: string, maxConcurrentRequests: number): boolean {
    const current = this.activeCounts.get(tenantId) ?? 0;
    if (current >= maxConcurrentRequests) return false;
    this.activeCounts.set(tenantId, current + 1);
    return true;
  }

  release(tenantId: string): void {
    const current = this.activeCounts.get(tenantId) ?? 0;
    if (current <= 1) this.activeCounts.delete(tenantId);
    else this.activeCounts.set(tenantId, current - 1);
  }

  getActiveCount(tenantId: string): number {
    return this.activeCounts.get(tenantId) ?? 0;
  }

  clear(): void {
    this.activeCounts.clear();
  }
}
