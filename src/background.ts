import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { dataDir, serveLogPath } from "./paths";
import type { ServeEntry } from "./service";

/**
 * Background mode for Linux and Windows, where there is no launchd: Jevo re-runs itself as a
 * detached `serve --foreground` that writes to serve.log, and records its pid so `jevo stop`
 * and `jevo status` find it. It does not survive a reboot; `jevo` (or `jevo-claude`, which
 * starts it when needed) brings it back.
 */

export function backgroundPidPath(): string {
  return process.env.JEVONIAN_PID_FILE || join(dataDir(), "serve.pid");
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function readBackgroundPid(): number | undefined {
  try {
    const pid = Number.parseInt(readFileSync(backgroundPidPath(), "utf8").trim(), 10);
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

export interface BackgroundStatus {
  running: boolean;
  pid?: number;
  logPath: string;
  pidPath: string;
}

export function backgroundStatus(): BackgroundStatus {
  const pid = readBackgroundPid();
  const running = pid !== undefined && isAlive(pid);
  return {
    running,
    ...(running && pid ? { pid } : {}),
    logPath: serveLogPath(),
    pidPath: backgroundPidPath(),
  };
}

export function startBackground(entry: ServeEntry, extraArgs: string[] = []): BackgroundStatus {
  const current = backgroundStatus();
  if (current.running) return current;
  const logPath = serveLogPath();
  mkdirSync(dirname(logPath), { recursive: true });
  const log = openSync(logPath, "a");
  try {
    const child = spawn(entry.node, [entry.entry, "serve", "--foreground", ...extraArgs], {
      detached: true,
      stdio: ["ignore", log, log],
      windowsHide: true,
      env: { ...process.env, JEVONIAN_NO_OPEN: "1", JEVONIAN_BACKGROUND: "1" },
    });
    child.unref();
    if (!child.pid) throw new Error("Jevo could not start in the background.");
    mkdirSync(dirname(backgroundPidPath()), { recursive: true });
    writeFileSync(backgroundPidPath(), `${child.pid}\n`);
    return { running: true, pid: child.pid, logPath, pidPath: backgroundPidPath() };
  } finally {
    closeSync(log);
  }
}

export function stopBackground(): boolean {
  const pid = readBackgroundPid();
  rmSync(backgroundPidPath(), { force: true });
  if (pid === undefined || !isAlive(pid)) return false;
  try {
    process.kill(pid);
    return true;
  } catch {
    return false;
  }
}

/**
 * Called by a background `serve` once it listens: an in-place update restarts under a new pid,
 * and `jevo stop` must find that one.
 */
export function recordBackgroundPid(env: NodeJS.ProcessEnv = process.env): void {
  if (env.JEVONIAN_BACKGROUND !== "1") return;
  try {
    mkdirSync(dirname(backgroundPidPath()), { recursive: true });
    writeFileSync(backgroundPidPath(), `${process.pid}\n`);
  } catch {
    // best-effort
  }
}

/** Whether a Jevo router answers on this port. */
export async function routerHealthy(port: number, timeoutMs = 1_000): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/healthz`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export async function waitForRouter(port: number, timeoutMs = 20_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await routerHealthy(port)) return true;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return false;
}
