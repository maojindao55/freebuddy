import { electronModule } from "../shared/electronModule.js";

/**
 * Minimal port over Electron's `powerSaveBlocker` so the cloud remote control can
 * keep the desktop awake without importing Electron into its tests.
 */
export interface SleepBlockerPort {
  /** Acquires one system assertion and returns its release function, or null when unsupported. */
  acquire(): (() => void) | null;
}

/**
 * `prevent-app-suspension` keeps the system awake while still letting the display
 * sleep and without claiming the higher-precedence `prevent-display-sleep` level.
 */
export function createPowerSaveBlocker(): SleepBlockerPort {
  return {
    acquire() {
      const blocker = electronModule()?.powerSaveBlocker;
      if (!blocker || typeof blocker.start !== "function") return null;
      try {
        const id = blocker.start("prevent-app-suspension");
        let released = false;
        return () => {
          if (released) return;
          released = true;
          try {
            if (blocker.isStarted(id)) blocker.stop(id);
          } catch {
            /* best-effort */
          }
        };
      } catch {
        return null;
      }
    }
  };
}

/** Edge-triggered owner of at most one assertion; repeated syncs never stack blockers. */
export class SleepBlockerHolder {
  private release: (() => void) | undefined;

  constructor(private readonly port: SleepBlockerPort | undefined) {}

  get active(): boolean {
    return this.release !== undefined;
  }

  sync(shouldHold: boolean): void {
    if (shouldHold) {
      if (!this.release) {
        const release = this.port?.acquire() ?? null;
        if (release) this.release = release;
      }
      return;
    }
    this.releaseNow();
  }

  releaseNow(): void {
    const release = this.release;
    this.release = undefined;
    try {
      release?.();
    } catch {
      /* best-effort */
    }
  }
}
