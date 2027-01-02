// Cross-platform OS idle-sleep inhibitor for the Herald daemon.
// - macOS: `/usr/bin/caffeinate -i -w <pid>`
// - Linux: `systemd-inhibit --what=idle:sleep --who=Herald --mode=block sleep infinity`
//
// Modes (`runtime.preventSleep`):
// - "off" (default): never inhibits sleep, spawns zero helper processes.
// - "while-busy": inhibits sleep while a hub chat turn or worker task is active.
// - "always": inhibits sleep for the entire lifetime of the daemon process.
//
// Battery floor (`runtime.lowBatterySleepPct`):
// - When > 0 on a battery-powered machine, periodically polls battery status while
//   holding sleep; releases the inhibitor immediately at or below the floor so the
//   laptop can sleep safely, and resumes once back on AC or above `floor + 5`.

import { spawn as nodeSpawn, spawnSync as nodeSpawnSync } from "node:child_process";
import { existsSync as nodeExistsSync } from "node:fs";
import type { PreventSleepMode } from "../config";

export type SleepInhibitorBackend = "caffeinate" | "systemd-inhibit" | "none";

export interface BatteryStatus {
  onBattery: boolean;
  percent: number;
}

export interface ReadBatteryStatusOptions {
  platform?: NodeJS.Platform;
  execPmset?: () => string | null;
}

export const DEFAULT_LOW_BATTERY_SLEEP_PCT = 15;
export const DEFAULT_BATTERY_POLL_INTERVAL_MS = 60_000;
export const LOW_BATTERY_RESUME_HYSTERESIS_PCT = 5;

export interface SleepInhibitorStatus {
  mode: PreventSleepMode;
  active: boolean;
  backend: SleepInhibitorBackend;
  pausedForLowBattery: boolean;
  batteryPercent?: number;
}

export interface SleepInhibitorChild {
  kill: (signal?: NodeJS.Signals | number) => boolean | void;
  unref?: () => void;
  on?: (event: string, listener: (...args: unknown[]) => void) => void;
}

export interface SleepInhibitorOptions {
  mode?: PreventSleepMode;
  /** Pause sleep inhibition on battery at or below this percentage (0..50; 0 disables). Default: 15. */
  lowBatterySleepPct?: number;
  /** Battery status polling interval in ms while holding sleep. Default: 60_000. */
  batteryPollIntervalMs?: number;
  /** Injectable battery status probe (defaults to `readBatteryStatus({ platform })`). */
  readBatteryStatus?: () => BatteryStatus | null;
  /** Fires once each time sleep inhibition pauses due to low battery. */
  onLowBatteryPause?: (battery: BatteryStatus) => void;
  platform?: NodeJS.Platform;
  pid?: number;
  caffeinatePath?: string;
  systemdInhibitPath?: string;
  existsSyncFn?: (p: string) => boolean;
  whichFn?: (bin: string) => string | null;
  spawnFn?: (cmd: string, args: string[]) => SleepInhibitorChild;
  log?: (msg: string) => void;
}

/** Parses `pmset -g batt` stdout on macOS into `{ onBattery, percent }` or `null` when no battery is present. */
export function parsePmsetBatteryOutput(output: string): BatteryStatus | null {
  if (!output || output.trim().length === 0) return null;
  const lines = output.split(/\r?\n/);
  let percent: number | null = null;
  let lineIndicatesDischarging = false;
  let lineIndicatesAc = false;

  for (const line of lines) {
    if (/\bpresent:\s*false\b/i.test(line)) continue;
    const pctMatch = line.match(/\b(\d{1,3})%/);
    if (!pctMatch) continue;
    const parsed = Number.parseInt(pctMatch[1]!, 10);
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 100) {
      percent = parsed;
      lineIndicatesDischarging = /\bdischarging\b/i.test(line);
      lineIndicatesAc =
        !lineIndicatesDischarging &&
        /\b(?:charging|charged|AC attached|finishing charge)\b/i.test(line);
      break;
    }
  }

  if (percent === null) return null;

  let onBattery: boolean;
  if (/Now drawing from 'Battery Power'/i.test(output)) {
    onBattery = true;
  } else if (/Now drawing from 'AC Power'/i.test(output)) {
    onBattery = false;
  } else if (lineIndicatesDischarging) {
    onBattery = true;
  } else if (lineIndicatesAc) {
    onBattery = false;
  } else {
    return null;
  }

  return { onBattery, percent };
}

/**
 * Probes battery status on macOS via `/usr/bin/pmset -g batt`.
 * Returns `null` cleanly on Linux/non-macOS platforms, desktops without a battery, or probe errors.
 */
export function readBatteryStatus(opts: ReadBatteryStatusOptions = {}): BatteryStatus | null {
  const platform = opts.platform ?? process.platform;
  if (platform !== "darwin") return null;
  try {
    let stdout: string | null;
    if (opts.execPmset !== undefined) {
      stdout = opts.execPmset();
    } else {
      const res = nodeSpawnSync("/usr/bin/pmset", ["-g", "batt"], {
        encoding: "utf8",
        timeout: 2_000,
        stdio: ["ignore", "pipe", "ignore"],
      });
      if (res.error || res.status !== 0 || typeof res.stdout !== "string") {
        return null;
      }
      stdout = res.stdout;
    }
    if (typeof stdout !== "string") return null;
    return parsePmsetBatteryOutput(stdout);
  } catch {
    return null;
  }
}

/** Parses `/sleep` CLI/chat arguments including friendly aliases. */
export function parsePreventSleepArg(raw: string): PreventSleepMode | null {
  const norm = raw.trim().toLowerCase();
  if (norm === "off" || norm === "none" || norm === "never" || norm === "false" || norm === "0") {
    return "off";
  }
  if (norm === "while-busy" || norm === "busy" || norm === "active") {
    return "while-busy";
  }
  if (norm === "always" || norm === "on" || norm === "awake" || norm === "true" || norm === "1") {
    return "always";
  }
  return null;
}

function normalizeLowBatteryPct(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) return DEFAULT_LOW_BATTERY_SLEEP_PCT;
  return Math.max(0, Math.min(50, Math.floor(raw)));
}

function defaultSpawn(cmd: string, args: string[]): SleepInhibitorChild {
  const child = nodeSpawn(cmd, args, { stdio: "ignore" });
  return {
    kill: (signal) => child.kill(signal),
    unref: () => child.unref(),
    on: (event, listener) => {
      child.on(event, listener as (...args: unknown[]) => void);
    },
  };
}

/** Manages an OS sleep-prevention subprocess reconciled against mode, busy state, and battery floor. */
export class SleepInhibitor {
  private mode: PreventSleepMode;
  private lowBatterySleepPct: number;
  private hubBusy = false;
  private activeTasks = 0;
  private child: SleepInhibitorChild | null = null;
  private backend: SleepInhibitorBackend = "none";
  private pausedForLowBattery = false;
  private lastBatteryPercent: number | null = null;
  private batteryTimer: ReturnType<typeof setInterval> | null = null;
  private warnedUnavailable = false;
  private stopped = false;

  private readonly platform: NodeJS.Platform;
  private readonly pid: number;
  private readonly caffeinatePath: string;
  private readonly systemdInhibitPath: string | undefined;
  private readonly batteryPollIntervalMs: number;
  private readonly batteryMonitoringEnabled: boolean;
  private readonly readBatteryStatusFn: () => BatteryStatus | null;
  private readonly onLowBatteryPause: ((battery: BatteryStatus) => void) | undefined;
  private readonly existsSyncFn: (p: string) => boolean;
  private readonly whichFn: (bin: string) => string | null;
  private readonly spawnFn: (cmd: string, args: string[]) => SleepInhibitorChild;
  private readonly log: (msg: string) => void;

  constructor(opts: SleepInhibitorOptions = {}) {
    this.mode = opts.mode ?? "off";
    this.lowBatterySleepPct = normalizeLowBatteryPct(opts.lowBatterySleepPct);
    this.platform = opts.platform ?? process.platform;
    this.pid = opts.pid ?? process.pid;
    this.caffeinatePath = opts.caffeinatePath ?? "/usr/bin/caffeinate";
    this.systemdInhibitPath = opts.systemdInhibitPath;
    this.batteryPollIntervalMs =
      opts.batteryPollIntervalMs !== undefined &&
      Number.isFinite(opts.batteryPollIntervalMs) &&
      opts.batteryPollIntervalMs > 0
        ? Math.floor(opts.batteryPollIntervalMs)
        : DEFAULT_BATTERY_POLL_INTERVAL_MS;
    this.batteryMonitoringEnabled =
      this.platform === "darwin" || opts.readBatteryStatus !== undefined;
    this.readBatteryStatusFn =
      opts.readBatteryStatus ?? (() => readBatteryStatus({ platform: this.platform }));
    this.onLowBatteryPause = opts.onLowBatteryPause;
    this.existsSyncFn = opts.existsSyncFn ?? nodeExistsSync;
    this.whichFn = opts.whichFn ?? ((bin) => Bun.which(bin));
    this.spawnFn = opts.spawnFn ?? defaultSpawn;
    this.log = opts.log ?? (() => {});
    this.reconcile();
  }

  private wantsInhibit(): boolean {
    if (this.stopped) return false;
    if (this.mode === "always") return true;
    if (this.mode === "while-busy") return this.hubBusy || this.activeTasks > 0;
    return false;
  }

  private shouldInhibit(): boolean {
    return this.wantsInhibit() && !this.pausedForLowBattery;
  }

  private shouldPollBattery(): boolean {
    if (this.stopped || !this.batteryMonitoringEnabled || this.lowBatterySleepPct <= 0) {
      return false;
    }
    return this.wantsInhibit() || this.pausedForLowBattery;
  }

  setMode(mode: PreventSleepMode): void {
    this.mode = mode;
    this.reconcile();
  }

  setLowBatterySleepPct(pct: number): void {
    this.lowBatterySleepPct = normalizeLowBatteryPct(pct);
    if (this.lowBatterySleepPct <= 0) {
      this.pausedForLowBattery = false;
      this.lastBatteryPercent = null;
      this.stopBatteryTimer();
      this.reconcileChildAndTimer();
      return;
    }
    if (this.shouldPollBattery()) {
      this.checkBattery();
    }
    this.reconcileChildAndTimer();
  }

  setHubBusy(busy: boolean): void {
    this.hubBusy = busy;
    this.reconcile();
  }

  setActiveTasks(count: number): void {
    const normalized = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
    this.activeTasks = normalized;
    this.reconcile();
  }

  /** Performs one battery check and updates pause/resume state accordingly. */
  checkBattery(): void {
    if (!this.shouldPollBattery()) return;
    let status: BatteryStatus | null = null;
    try {
      status = this.readBatteryStatusFn();
    } catch {
      status = null;
    }
    const changed = this.applyBatteryReading(status);
    if (changed) {
      this.reconcileChildAndTimer();
    }
  }

  getStatus(): SleepInhibitorStatus {
    return {
      mode: this.mode,
      active: this.child !== null,
      backend: this.child !== null ? this.backend : "none",
      pausedForLowBattery: this.pausedForLowBattery,
      ...(this.pausedForLowBattery && this.lastBatteryPercent !== null
        ? { batteryPercent: this.lastBatteryPercent }
        : {}),
    };
  }

  stop(): void {
    this.stopped = true;
    this.stopBatteryTimer();
    this.releaseChild();
  }

  private stopBatteryTimer(): void {
    if (this.batteryTimer !== null) {
      clearInterval(this.batteryTimer);
      this.batteryTimer = null;
    }
  }

  private applyBatteryReading(status: BatteryStatus | null): boolean {
    if (this.stopped || this.lowBatterySleepPct <= 0 || status === null) {
      return false;
    }
    if (!this.pausedForLowBattery) {
      if (status.onBattery && status.percent <= this.lowBatterySleepPct) {
        this.pausedForLowBattery = true;
        this.lastBatteryPercent = status.percent;
        this.releaseChild();
        try {
          this.onLowBatteryPause?.(status);
        } catch {
          // Callback errors must never corrupt inhibitor state.
        }
        return true;
      }
      return false;
    }

    this.lastBatteryPercent = status.percent;
    const resumeThreshold = this.lowBatterySleepPct + LOW_BATTERY_RESUME_HYSTERESIS_PCT;
    if (!status.onBattery || status.percent > resumeThreshold) {
      this.pausedForLowBattery = false;
      this.lastBatteryPercent = null;
      return true;
    }
    return false;
  }

  private releaseChild(): void {
    const current = this.child;
    this.child = null;
    this.backend = "none";
    if (current === null) return;
    try {
      current.kill("SIGTERM");
    } catch {
      // Child may already have exited.
    }
  }

  private resolveBackend(): { cmd: string; args: string[]; backend: SleepInhibitorBackend } | null {
    if (this.platform === "darwin") {
      if (this.existsSyncFn(this.caffeinatePath)) {
        return {
          cmd: this.caffeinatePath,
          args: ["-i", "-w", String(this.pid)],
          backend: "caffeinate",
        };
      }
      return null;
    }
    if (this.platform === "linux") {
      const bin =
        this.systemdInhibitPath !== undefined && this.existsSyncFn(this.systemdInhibitPath)
          ? this.systemdInhibitPath
          : this.whichFn("systemd-inhibit");
      if (bin && this.existsSyncFn(bin)) {
        return {
          cmd: bin,
          args: [
            "--what=idle:sleep",
            "--who=Herald",
            "--why=Herald daemon active",
            "--mode=block",
            "sleep",
            "infinity",
          ],
          backend: "systemd-inhibit",
        };
      }
      return null;
    }
    return null;
  }

  private reconcile(): void {
    if (this.stopped || this.mode === "off") {
      this.pausedForLowBattery = false;
      this.lastBatteryPercent = null;
      this.stopBatteryTimer();
      this.releaseChild();
      return;
    }

    if (this.lowBatterySleepPct <= 0) {
      this.pausedForLowBattery = false;
      this.lastBatteryPercent = null;
      this.stopBatteryTimer();
    } else if (this.batteryMonitoringEnabled && this.wantsInhibit() && this.child === null) {
      // Check immediately before spawning so we never briefly spawn caffeinate when already below the floor.
      let status: BatteryStatus | null = null;
      try {
        status = this.readBatteryStatusFn();
      } catch {
        status = null;
      }
      this.applyBatteryReading(status);
    }

    this.reconcileChildAndTimer();
  }

  private reconcileChildAndTimer(): void {
    const want = this.shouldInhibit();
    if (!want) {
      if (this.child !== null) {
        this.releaseChild();
      }
    } else if (this.child === null) {
      const spec = this.resolveBackend();
      if (spec === null) {
        if (!this.warnedUnavailable) {
          this.warnedUnavailable = true;
          this.log(
            `preventSleep "${this.mode}" requested, but no sleep inhibitor binary was found for platform "${this.platform}"`,
          );
        }
      } else {
        try {
          const child = this.spawnFn(spec.cmd, spec.args);
          child.unref?.();
          this.child = child;
          this.backend = spec.backend;
          child.on?.("exit", () => {
            if (this.child === child) {
              this.child = null;
              this.backend = "none";
            }
          });
          child.on?.("error", () => {
            if (this.child === child) {
              this.child = null;
              this.backend = "none";
            }
          });
        } catch (err) {
          if (!this.warnedUnavailable) {
            this.warnedUnavailable = true;
            this.log(
              `preventSleep failed to spawn ${spec.backend}: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      }
    }

    if (this.shouldPollBattery()) {
      if (this.batteryTimer === null) {
        this.batteryTimer = setInterval(() => {
          this.checkBattery();
        }, this.batteryPollIntervalMs);
        this.batteryTimer.unref?.();
      }
    } else {
      this.stopBatteryTimer();
    }
  }
}
