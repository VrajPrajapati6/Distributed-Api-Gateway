/** Tracks concurrent admitted requests for the gateway and each backend service. */
export class AdmissionController {
  private gatewayActive = 0;
  private readonly serviceActive = new Map<string, number>();

  tryAcquireGateway(maxConcurrent: number): boolean {
    if (this.gatewayActive >= maxConcurrent) return false;
    this.gatewayActive += 1;
    return true;
  }

  releaseGateway(): void {
    if (this.gatewayActive > 0) this.gatewayActive -= 1;
  }

  tryAcquireService(serviceName: string, maxConcurrent: number): boolean {
    const current = this.serviceActive.get(serviceName) ?? 0;
    if (current >= maxConcurrent) return false;
    this.serviceActive.set(serviceName, current + 1);
    return true;
  }

  releaseService(serviceName: string): void {
    const current = this.serviceActive.get(serviceName) ?? 0;
    if (current <= 1) this.serviceActive.delete(serviceName);
    else this.serviceActive.set(serviceName, current - 1);
  }

  getGatewayActive(): number {
    return this.gatewayActive;
  }

  getServiceActive(serviceName: string): number {
    return this.serviceActive.get(serviceName) ?? 0;
  }

  clear(): void {
    this.gatewayActive = 0;
    this.serviceActive.clear();
  }
}
