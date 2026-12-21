import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isAlive } from "./background";
import { brainCredentialName } from "./brain";
import type { Config } from "./config";
import { getCredential, setCredential } from "./credentials";
import { dataDir } from "./paths";

/**
 * Von (https://github.com/wfzyx/von, Apache-2.0) is an open-source SystemOne decision model:
 * the same wire protocol as TypeSafe's Jev, served from this machine. Offline mode installs it
 * into its own Python environment under Jevo's data directory, downloads the weights once
 * (~3 GB from Hugging Face), and runs `von serve` on loopback next to the router.
 */

export const VON_PACKAGE = "von-sdk";
export const VON_HF_REPO = "wfzyx/von";
/** CPU-only torch wheels: a fraction of the default CUDA download on Linux and Windows. */
export const TORCH_CPU_INDEX = "https://download.pytorch.org/whl/cpu";
const MIN_PYTHON: [number, number] = [3, 12];
const LOG_LINES = 40;

export type VonPhase =
  | "not-installed"
  | "installing"
  | "installed"
  | "starting"
  | "running"
  | "stopped"
  | "error";

export interface VonStatus {
  phase: VonPhase;
  installed: boolean;
  weightsReady: boolean;
  running: boolean;
  port: number;
  pid?: number;
  /** One line on what is happening now, for the dashboard and the CLI. */
  step?: string;
  error?: string;
  log: string[];
  dir: string;
}

export function vonDir(): string {
  return process.env.JEVO_VON_DIR || join(dataDir(), "von");
}

export function vonVenvDir(): string {
  return join(vonDir(), "venv");
}

/** Executables inside a venv live in `Scripts` with `.exe` on Windows, `bin` elsewhere. */
export function venvExecutable(
  venv: string,
  name: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return platform === "win32" ? join(venv, "Scripts", `${name}.exe`) : join(venv, "bin", name);
}

function readyMarker(): string {
  return join(vonDir(), "ready.json");
}

function weightsMarker(): string {
  return join(vonDir(), "weights.json");
}

export function vonLogPath(): string {
  return join(vonDir(), "von.log");
}

export function isVonInstalled(): boolean {
  return existsSync(readyMarker()) && existsSync(venvExecutable(vonVenvDir(), "von"));
}

export function vonWeightsReady(): boolean {
  return existsSync(weightsMarker());
}

/** The key that keeps other local programs off Von. It never leaves this machine. */
export function ensureVonKey(): string {
  const name = brainCredentialName("von");
  const existing = getCredential(name);
  if (existing) return existing;
  const key = randomBytes(24).toString("hex");
  setCredential(name, key);
  return key;
}

export function vonKey(): string | undefined {
  return getCredential(brainCredentialName("von"));
}

/** Python candidates in the order tried; the first at 3.12 or newer is used. */
export function pythonCandidates(platform: NodeJS.Platform = process.platform): string[][] {
  if (platform === "win32") {
    return [["py", "-3.13"], ["py", "-3.12"], ["python"], ["python3"]];
  }
  return [["python3.13"], ["python3.12"], ["python3"], ["python"]];
}

export function parsePythonVersion(text: string): [number, number] | undefined {
  const match = /(\d+)\.(\d+)/.exec(text);
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2])];
}

export function pythonIsNewEnough(version: [number, number] | undefined): boolean {
  if (!version) return false;
  return version[0] > MIN_PYTHON[0] || (version[0] === MIN_PYTHON[0] && version[1] >= MIN_PYTHON[1]);
}

export function findPython(platform: NodeJS.Platform = process.platform): string[] | undefined {
  for (const candidate of pythonCandidates(platform)) {
    const [command, ...args] = candidate;
    if (!command) continue;
    const run = spawnSync(command, [...args, "-c", "import sys; print('%d.%d' % sys.version_info[:2])"], {
      encoding: "utf8",
      windowsHide: true,
    });
    if (run.status === 0 && pythonIsNewEnough(parsePythonVersion(run.stdout))) return candidate;
  }
  return undefined;
}

function hasCommand(command: string): boolean {
  const run = spawnSync(command, ["--version"], { stdio: "ignore", windowsHide: true });
  return run.status === 0;
}

export function pythonInstallHint(platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") return "winget install Python.Python.3.12  (or python.org/downloads)";
  if (platform === "darwin") return "brew install python@3.12  (or python.org/downloads)";
  return "sudo apt install python3.12 python3.12-venv  (or your distribution's equivalent)";
}

/**
 * The commands that build Von's environment, in order. `uv` is preferred when present because
 * it fetches a matching Python itself; otherwise a system Python 3.12+ makes a venv.
 */
export function installPlan(options: {
  venv: string;
  python?: string[];
  uv?: boolean;
  platform?: NodeJS.Platform;
}): Array<{ step: string; command: string[]; fallback?: string[] }> {
  const platform = options.platform ?? process.platform;
  const py = venvExecutable(options.venv, "python", platform);
  // macOS wheels are CPU/MPS already; elsewhere the default torch wheel bundles CUDA (GBs).
  const torchIndex = platform === "darwin" ? [] : ["--index-url", TORCH_CPU_INDEX];
  const plan: Array<{ step: string; command: string[]; fallback?: string[] }> = [];
  if (options.uv) {
    plan.push({
      step: "Creating Von's Python environment",
      command: ["uv", "venv", "--python", "3.12", "--seed", options.venv],
    });
  } else {
    if (!options.python) throw new Error("no Python 3.12+ found");
    plan.push({
      step: "Creating Von's Python environment",
      command: [...options.python, "-m", "venv", options.venv],
    });
    plan.push({
      step: "Updating pip",
      command: [py, "-m", "pip", "install", "--quiet", "--upgrade", "pip"],
    });
  }
  const pip = options.uv ? ["uv", "pip", "install", "--python", py] : [py, "-m", "pip", "install"];
  plan.push({
    step: "Installing torch (CPU build)",
    command: [...pip, ...torchIndex, "torch"],
    // A network that blocks download.pytorch.org still reaches PyPI: the default wheel is
    // larger but works the same on CPU.
    ...(torchIndex.length > 0 ? { fallback: [...pip, "torch"] } : {}),
  });
  plan.push({ step: "Installing von-sdk", command: [...pip, VON_PACKAGE] });
  return plan;
}

/** Downloads Von's weights into the Hugging Face cache without loading them. */
export function weightsCommand(venv: string, platform: NodeJS.Platform = process.platform): string[] {
  return [
    venvExecutable(venv, "python", platform),
    "-c",
    `from huggingface_hub import snapshot_download; print(snapshot_download(${JSON.stringify(VON_HF_REPO)}))`,
  ];
}

export function vonServeArgs(config: Pick<Config, "von">): string[] {
  return ["serve", "--host", "127.0.0.1", "--port", String(config.von.port), "--device", config.von.device];
}

/** Von's environment: its key, a loopback-only CORS origin, and no GPU when on CPU. */
export function vonServeEnv(
  config: Pick<Config, "von">,
  key: string,
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return {
    ...env,
    VON_API_KEY: key,
    // Jevo calls Von from Node, not a browser: no page gets a CORS grant (Von defaults to "*").
    VON_CORS_ORIGINS: `http://127.0.0.1:${config.von.port}`,
    ...(config.von.device === "cpu" ? { CUDA_VISIBLE_DEVICES: "" } : {}),
    PYTHONUNBUFFERED: "1",
  };
}

async function healthy(port: number, timeoutMs = 1_500): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return false;
    const body = (await response.json().catch(() => ({}))) as { service?: string };
    return body.service === "von-decision-server";
  } catch {
    return false;
  }
}

/** One small decision, so the weights are loaded into memory before the first real turn. */
async function warmUp(port: number, key: string, timeoutMs: number): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/systemone`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: "von-latest",
        state: { last_user_message: "hi" },
        questions: {
          model: {
            type: "choice",
            instructions: "Which kind of work is the next turn of this coding agent?",
            criteria: { chat: "casual chat", execute: "implementation" },
          },
        },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return response.ok;
  } catch {
    return false;
  }
}

/** Owns Von for one Jevo server: install, start, stop, and what the dashboard shows. */
export class VonManager {
  private child: ChildProcess | undefined;
  private phase: VonPhase;
  private step: string | undefined;
  private error: string | undefined;
  private readonly lines: string[] = [];
  private installing: Promise<void> | undefined;
  private starting: Promise<void> | undefined;
  private port: number;
  /** Bumped by stop(): a start() begun before it gives up instead of starting Von anyway. */
  private generation = 0;
  private startingGeneration = 0;
  private readonly getConfig: () => Config;

  constructor(getConfig: () => Config) {
    this.getConfig = getConfig;
    this.port = getConfig().von.port;
    this.phase = isVonInstalled() ? "installed" : "not-installed";
    process.once("exit", () => this.child?.kill());
  }

  private log(line: string): void {
    for (const part of line.split(/\r?\n/)) {
      const text = part.trimEnd();
      if (!text) continue;
      this.lines.push(text);
      if (this.lines.length > LOG_LINES) this.lines.shift();
      try {
        mkdirSync(vonDir(), { recursive: true });
        appendFileSync(vonLogPath(), `${text}\n`);
      } catch {
        // logging is best-effort
      }
    }
  }

  async status(): Promise<VonStatus> {
    const running = this.phase === "running" ? await healthy(this.port) : false;
    if (this.phase === "running" && !running) {
      this.phase = "error";
      this.error = this.error ?? "Von stopped answering. See the log below.";
    }
    return {
      phase: this.phase,
      installed: isVonInstalled(),
      weightsReady: vonWeightsReady(),
      running,
      port: this.port,
      ...(this.child?.pid && running ? { pid: this.child.pid } : {}),
      ...(this.step ? { step: this.step } : {}),
      ...(this.error ? { error: this.error } : {}),
      log: [...this.lines],
      dir: vonDir(),
    };
  }

  private run(step: string, command: string[]): Promise<void> {
    this.step = step;
    this.log(`$ ${command.join(" ")}`);
    const [bin, ...args] = command;
    return new Promise((resolve, reject) => {
      if (!bin) return reject(new Error("empty command"));
      const child = spawn(bin, args, {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: { ...process.env, PIP_DISABLE_PIP_VERSION_CHECK: "1", PYTHONUNBUFFERED: "1" },
      });
      child.stdout?.on("data", (chunk: Buffer) => this.log(chunk.toString()));
      child.stderr?.on("data", (chunk: Buffer) => this.log(chunk.toString()));
      child.on("error", (error) => reject(new Error(`${step} failed: ${error.message}`)));
      child.on("close", (code) =>
        code === 0 ? resolve() : reject(new Error(`${step} failed (exit ${code}). See the log.`)),
      );
    });
  }

  /** Install Von and download its weights. Safe to call again: finished steps are skipped. */
  install(): Promise<void> {
    if (this.installing) return this.installing;
    this.installing = (async () => {
      this.phase = "installing";
      this.error = undefined;
      let locked = false;
      try {
        mkdirSync(vonDir(), { recursive: true });
        locked = takeInstallLock();
        if (!isVonInstalled()) {
          const uv = hasCommand("uv");
          const python = uv ? undefined : findPython();
          if (!uv && !python) {
            throw new Error(
              `Von needs Python 3.12 or newer, and none was found. Install it, then try again: ${pythonInstallHint()}`,
            );
          }
          rmSync(vonVenvDir(), { recursive: true, force: true });
          for (const { step, command, fallback } of installPlan({ venv: vonVenvDir(), python, uv })) {
            try {
              await this.run(step, command);
            } catch (error) {
              if (!fallback) throw error;
              this.log("CPU-only torch index unreachable; installing torch from PyPI instead.");
              await this.run(`${step}, from PyPI`, fallback);
            }
          }
          writeFileSync(readyMarker(), `${JSON.stringify({ at: new Date().toISOString() })}\n`);
        }
        if (!vonWeightsReady()) {
          await this.run("Downloading the Von model (~3 GB, once)", weightsCommand(vonVenvDir()));
          writeFileSync(weightsMarker(), `${JSON.stringify({ at: new Date().toISOString() })}\n`);
        }
        ensureVonKey();
        this.phase = "installed";
        this.step = undefined;
        this.log("Von is installed.");
      } catch (error) {
        this.phase = "error";
        this.error = error instanceof Error ? error.message : String(error);
        this.log(this.error);
        throw error;
      } finally {
        if (locked) rmSync(installLockPath(), { force: true });
        this.installing = undefined;
      }
    })();
    return this.installing;
  }

  /** Start Von (installing it first when needed) and wait until it answers a decision. */
  start(): Promise<void> {
    if (this.starting && this.startingGeneration === this.generation) return this.starting;
    // A start that stop() cancelled may still be winding down: this one waits for it.
    const previous = this.starting;
    const generation = this.generation;
    this.startingGeneration = generation;
    const stopped = () => this.generation !== generation;
    // Report the start at once, so a status read right after this call does not show "stopped".
    if (this.phase !== "installing" && this.phase !== "running") {
      this.phase = "starting";
      this.step = "Starting Von";
      this.error = undefined;
    }
    let run: Promise<void> | undefined;
    run = (async () => {
      try {
        // Always yields once, so `run` is assigned before the finally below reads it.
        await previous?.catch(() => {});
        if (stopped()) return;
        const config = this.getConfig();
        this.port = config.von.port;
        if (!isVonInstalled() || !vonWeightsReady()) await this.install();
        if (stopped()) return;
        const key = ensureVonKey();
        this.phase = "starting";
        this.error = undefined;
        const up = await healthy(this.port);
        if (stopped()) return;
        if (!up) {
          this.step = `Starting Von on 127.0.0.1:${this.port}`;
          this.child?.kill();
          const child = spawn(venvExecutable(vonVenvDir(), "von"), vonServeArgs(config), {
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
            env: vonServeEnv(config, key),
          });
          this.child = child;
          child.stdout?.on("data", (chunk: Buffer) => this.log(chunk.toString()));
          child.stderr?.on("data", (chunk: Buffer) => this.log(chunk.toString()));
          child.on("error", (error) => {
            this.phase = "error";
            this.error = `Von could not start: ${error.message}`;
          });
          child.on("exit", (code) => {
            if (this.child !== child) return;
            this.child = undefined;
            if (this.phase === "running" || this.phase === "starting") {
              this.phase = "error";
              this.error = `Von exited (code ${code}). See the log.`;
            }
          });
          const deadline = Date.now() + 120_000;
          while (!(await healthy(this.port))) {
            if (stopped()) return;
            if ((this.phase as VonPhase) === "error") throw new Error(this.error);
            if (Date.now() > deadline) throw new Error("Von did not come up within 2 minutes.");
            await new Promise((resolve) => setTimeout(resolve, 500));
          }
        }
        if (stopped()) return;
        this.step = "Loading the Von model into memory";
        const warm = await warmUp(this.port, key, 180_000);
        if (stopped()) return;
        if (!warm) {
          throw new Error("Von is up but did not answer a test decision. Check its log.");
        }
        this.phase = "running";
        this.step = undefined;
        this.log(`Von is answering on 127.0.0.1:${this.port}.`);
      } catch (error) {
        if (stopped()) return;
        this.phase = "error";
        this.error = error instanceof Error ? error.message : String(error);
        throw error;
      } finally {
        if (this.starting === run) this.starting = undefined;
      }
    })();
    this.starting = run;
    return run;
  }

  stop(): void {
    this.generation += 1;
    const child = this.child;
    this.child = undefined;
    child?.kill();
    this.step = undefined;
    this.phase = isVonInstalled() ? "stopped" : "not-installed";
  }
}

function installLockPath(): string {
  return join(vonDir(), "install.lock");
}

/**
 * One install at a time across processes: `jevo setup` or `jevo von install` in a terminal must
 * not delete the venv under a router that is installing into it.
 */
function takeInstallLock(): boolean {
  const path = installLockPath();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeFileSync(path, `${process.pid}\n`, { flag: "wx" });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const owner = Number.parseInt(readFileSync(path, "utf8").trim(), 10);
      if (Number.isInteger(owner) && owner > 0 && owner !== process.pid && isAlive(owner)) {
        throw new Error(
          `Von is being installed by another Jevo process (pid ${owner}). Wait for it, then check: jevo von status`,
        );
      }
      rmSync(path, { force: true });
    }
  }
  throw new Error(`Could not take the Von install lock at ${path}.`);
}

/** Last lines of Von's log on disk, for `jevo von status` when no server holds them. */
export function readVonLogTail(maxLines = 15): string[] {
  try {
    const lines = readFileSync(vonLogPath(), "utf8").split(/\r?\n/).filter(Boolean);
    return lines.slice(-maxLines);
  } catch {
    return [];
  }
}
