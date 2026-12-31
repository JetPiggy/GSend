/**
 * Holds a Screen Wake Lock while files are moving so a phone does not auto-lock
 * mid-transfer and freeze the browser tab. Re-acquires automatically when the page
 * returns to the foreground. Silently no-ops where the API is unavailable.
 */

interface WakeLockSentinelLike {
  released: boolean;
  release(): Promise<void>;
  addEventListener(type: "release", listener: () => void): void;
}

interface NavigatorWithWakeLock {
  wakeLock?: {
    request(type: "screen"): Promise<WakeLockSentinelLike>;
  };
}

export class WakeKeeper {
  private wanted = false;
  private sentinel: WakeLockSentinelLike | null = null;
  private requesting = false;

  constructor() {
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible" && this.wanted && !this.sentinel) {
          void this.acquire();
        }
      });
    }
  }

  setActive(active: boolean): void {
    if (active === this.wanted) return;
    this.wanted = active;
    if (active) void this.acquire();
    else void this.release();
  }

  private async acquire(): Promise<void> {
    if (!this.wanted || this.sentinel || this.requesting) return;
    if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
    const api = (navigator as unknown as NavigatorWithWakeLock).wakeLock;
    if (!api) return;

    this.requesting = true;
    try {
      const sentinel = await api.request("screen");
      if (!this.wanted) {
        await sentinel.release().catch(() => undefined);
        return;
      }
      this.sentinel = sentinel;
      sentinel.addEventListener("release", () => {
        if (this.sentinel === sentinel) this.sentinel = null;
      });
    } catch {
      /* low battery, permission policy, or unsupported */
    } finally {
      this.requesting = false;
    }
  }

  private async release(): Promise<void> {
    const sentinel = this.sentinel;
    this.sentinel = null;
    if (sentinel && !sentinel.released) {
      await sentinel.release().catch(() => undefined);
    }
  }
}
