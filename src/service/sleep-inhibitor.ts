// Cross-platform OS idle-sleep inhibitor for the Herald daemon.
// - macOS: `/usr/bin/caffeinate -i -w <pid>`
// - Linux: `systemd-inhibit --what=idle:sleep --who=Herald --mode=block sleep infinity`
//
// Modes (`runtime.preventSleep`):
// - "off" (default): never inhibits sleep, spawns zero helper processes.
// - "while-busy": inhibits sleep while a hub chat turn or worker task is active.
// - "always": inhibits sleep for the entire lifetime of the daemon process.

import { spawn as nodeSpawn } from "node:child_process";
import { existsSync as nodeExistsSync } from "node:fs";
import type { PreventSleepMode } from "../config";

export type SleepInhibitorBackend = "caffeinate" | "systemd-inhibit" | "none";

export interface SleepInhibitorStatus {
  mode: PreventSleepMode;
  active: boolean;
  backend: SleepInhibitorBackend;
}

export interface SleepInhibitorChild {
  kill: (signal?: NodeJS.Signals | number) => boolean | void;
  unref?: () => void;
  on?: (event: string, listener: (...args: unknown[]) => void) => void;
}

export interface SleepInhibitorOptions {
  mode?: PreventSleepMode;
  platform?: NodeJS.Platform;
  pid?: number;
  caffeinatePath?: string;
  systemdInhibitPath?: string;
  existsSyncFn?: (p: string) => boolean;
  whichFn?: (bin: string) => string | null;
  spawnFn?: (cmd: string, args: string[]) => SleepInhibitorChild;
  log?: (msg: string) => void;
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

/** Manages an OS sleep-prevention subprocess reconciled against mode & busy state. */
export class SleepInhibitor {
  private mode: PreventSleepMode;
  private hubBusy = false;
  private activeTasks = 0;
  private child: SleepInhibitorChild | null = null;
  private backend: SleepInhibitorBackend = "none";
  private warnedUnavailable = false;
  private stopped = false;

  private readonly platform: NodeJS.Platform;
  private readonly pid: number;
  private readonly caffeinatePath: string;
  private readonly systemdInhibitPath: string | undefined;
  private readonly existsSyncFn: (p: string) => boolean;
  private readonly whichFn: (bin: string) => string | null;
  private readonly spawnFn: (cmd: string, args: string[]) => SleepInhibitorChild;
  private readonly log: (msg: string) => void;

  constructor(opts: SleepInhibitorOptions = {}) {
    this.mode = opts.mode ?? "off";
    this.platform = opts.platform ?? process.platform;
    this.pid = opts.pid ?? process.pid;
    this.caffeinatePath = opts.caffeinatePath ?? "/usr/bin/caffeinate";
    this.systemdInhibitPath = opts.systemdInhibitPath;
    this.existsSyncFn = opts.existsSyncFn ?? nodeExistsSync;
    this.whichFn = opts.whichFn ?? ((bin) => Bun.which(bin));
    this.spawnFn = opts.spawnFn ?? defaultSpawn;
    this.log = opts.log ?? (() => {});
    this.reconcile();
  }

  private shouldInhibit(): boolean {
    if (this.stopped) return false;
    if (this.mode === "always") return true;
    if (this.mode === "while-busy") return this.hubBusy || this.activeTasks > 0;
    return false;
  }

  setMode(mode: PreventSleepMode): void {
    this.mode = mode;
    this.reconcile();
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

  getStatus(): SleepInhibitorStatus {
    return {
      mode: this.mode,
      active: this.child !== null,
      backend: this.child !== null ? this.backend : "none",
    };
  }

  stop(): void {
    this.stopped = true;
    this.releaseChild();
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
    const want = this.shouldInhibit();
    if (!want) {
      if (this.child !== null) {
        this.releaseChild();
      }
      return;
    }
    if (this.child !== null) return;

    const spec = this.resolveBackend();
    if (spec === null) {
      if (!this.warnedUnavailable) {
        this.warnedUnavailable = true;
        this.log(
          `preventSleep "${this.mode}" requested, but no sleep inhibitor binary was found for platform "${this.platform}"`,
        );
      }
      return;
    }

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
