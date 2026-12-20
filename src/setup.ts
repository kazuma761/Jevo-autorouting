import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline/promises";

import { backgroundStatus, routerHealthy, startBackground, waitForRouter } from "./background";
import { brainCredentialName } from "./brain";
import { findClaudeCodePath } from "./claude-code";
import { type BrainMode, type Config, loadConfig, parseConfig, saveConfig } from "./config";
import { getCredential } from "./credentials";
import { configPath } from "./paths";
import {
  ensureService,
  resolveServeEntry,
  type ServeEntry,
  servicePlistPath,
  startService,
} from "./service";
import {
  findPython,
  isVonInstalled,
  pythonInstallHint,
  VonManager,
  vonLogPath,
  vonWeightsReady,
} from "./von";

/**
 * `jevo setup`: one command from a fresh clone to a working `jevo-claude`, on macOS, Linux and
 * Windows. It detects the OS, checks what is installed, asks online or offline, installs Von
 * for offline, starts the router in the background, and puts `jevo` and `jevo-claude` on PATH.
 * Keys and logins are left to the dashboard: setup never asks for or stores a secret.
 */

export function osLabel(platform: NodeJS.Platform = process.platform): string {
  if (platform === "darwin") return "macOS";
  if (platform === "win32") return "Windows";
  if (platform === "linux") return "Linux";
  return platform;
}

/** Where the launchers go: a per-user folder that needs no admin rights. */
export function shimDir(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
): string {
  if (platform === "win32") {
    return join(env.LOCALAPPDATA || join(home, "AppData", "Local"), "Jevo", "bin");
  }
  return join(home, ".local", "bin");
}

export interface Shim {
  name: string;
  content: string;
}

/** `jevo` runs this checkout's CLI; `jevo-claude` runs Claude Code through the router. */
export function buildShims(entry: ServeEntry, platform: NodeJS.Platform = process.platform): Shim[] {
  if (platform === "win32") {
    const head = "@echo off\r\n";
    return [
      { name: "jevo.cmd", content: `${head}"${entry.node}" "${entry.entry}" %*\r\n` },
      {
        name: "jevo-claude.cmd",
        content:
          `${head}set CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT=1\r\n` +
          `"${entry.node}" "${entry.entry}" launch claude --model jevo/auto %*\r\n`,
      },
    ];
  }
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const head = "#!/bin/sh\n# Installed by `jevo setup`. Rerun it after moving the checkout.\n";
  return [
    { name: "jevo", content: `${head}exec ${quote(entry.node)} ${quote(entry.entry)} "$@"\n` },
    {
      name: "jevo-claude",
      content:
        `${head}CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT=1 exec ` +
        `${quote(entry.node)} ${quote(entry.entry)} launch claude --model jevo/auto "$@"\n`,
    },
  ];
}

export function pathHas(dir: string, pathValue = process.env.PATH ?? "", platform = process.platform): boolean {
  const norm = (value: string) =>
    platform === "win32" ? value.replace(/[\\/]+$/, "").toLowerCase() : value.replace(/\/+$/, "");
  return pathValue.split(platform === "win32" ? ";" : delimiter).some((entry) => norm(entry) === norm(dir));
}

/** The shell startup file a new terminal reads, for adding ~/.local/bin to PATH. */
export function shellRcFile(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  const shell = env.SHELL ?? "";
  if (shell.endsWith("zsh")) return join(home, ".zshrc");
  if (shell.endsWith("fish")) return join(home, ".config", "fish", "config.fish");
  return join(home, ".bashrc");
}

export function pathLine(dir: string, rcFile: string): string {
  return rcFile.endsWith("config.fish")
    ? `fish_add_path ${JSON.stringify(dir)}`
    : `export PATH="${dir}:$PATH"`;
}

function installShims(entry: ServeEntry): { dir: string; onPath: boolean; note?: string } {
  const dir = shimDir();
  mkdirSync(dir, { recursive: true });
  for (const shim of buildShims(entry)) {
    const path = join(dir, shim.name);
    writeFileSync(path, shim.content);
    if (process.platform !== "win32") chmodSync(path, 0o755);
  }
  if (pathHas(dir)) return { dir, onPath: true };
  if (process.platform === "win32") {
    // The user PATH, through .NET: setx would cut a long PATH at 1024 characters.
    const script =
      `$p=[Environment]::GetEnvironmentVariable('Path','User'); ` +
      `if (-not $p) { $p='' }; ` +
      `if (($p -split ';') -notcontains '${dir.replaceAll("'", "''")}') ` +
      `{ [Environment]::SetEnvironmentVariable('Path', ($p.TrimEnd(';') + ';${dir.replaceAll("'", "''")}').TrimStart(';'), 'User') }`;
    const run = spawnSync("powershell", ["-NoProfile", "-Command", script], {
      stdio: "ignore",
      windowsHide: true,
    });
    return run.status === 0
      ? { dir, onPath: false, note: "Added to your user PATH. Open a new terminal to use it." }
      : { dir, onPath: false, note: `Add ${dir} to your PATH to use these commands.` };
  }
  const rc = shellRcFile();
  const line = pathLine(dir, rc);
  const existing = existsSync(rc) ? readFileSync(rc, "utf8") : "";
  if (!existing.includes(line)) {
    mkdirSync(join(rc, ".."), { recursive: true });
    appendFileSync(rc, `${existing.endsWith("\n") || !existing ? "" : "\n"}\n# Jevo\n${line}\n`);
  }
  return { dir, onPath: false, note: `Added to ${rc}. Open a new terminal (or run: ${line}).` };
}

interface Check {
  name: string;
  ok: boolean;
  detail: string;
  required: boolean;
}

function commandVersion(command: string, args = ["--version"]): string | undefined {
  const run = spawnSync(command, args, { encoding: "utf8", windowsHide: true, shell: process.platform === "win32" });
  if (run.status !== 0) return undefined;
  return (run.stdout || run.stderr).trim().split(/\r?\n/)[0];
}

function prerequisites(mode: BrainMode): Check[] {
  const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
  const python = findPython();
  const uv = commandVersion("uv");
  const claude = findClaudeCodePath();
  return [
    {
      name: "Node.js",
      ok: major > 22 || (major === 22 && minor >= 15),
      detail: `v${process.versions.node} (needs 22.15 or newer)`,
      required: true,
    },
    {
      name: "Python",
      ok: Boolean(python || uv),
      detail: python
        ? `${python.join(" ")} (3.12+)`
        : uv
          ? `uv ${uv} (fetches Python itself)`
          : `none found at 3.12+. Install: ${pythonInstallHint()}`,
      // Skill routing needs Python online too, but routing works without it.
      required: mode === "offline",
    },
    {
      name: "Claude Code",
      ok: Boolean(claude),
      detail: claude ?? "not found. Install: npm install -g @anthropic-ai/claude-code",
      required: false,
    },
  ];
}

async function ask(question: string, choices: string[], fallback: string): Promise<string> {
  if (!process.stdin.isTTY) return fallback;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (;;) {
      const answer = (await rl.question(`${question} `)).trim().toLowerCase();
      if (!answer) return fallback;
      const match = choices.find((choice) => choice.startsWith(answer));
      if (match) return match;
      console.log(`  Please answer ${choices.join(" or ")}.`);
    }
  } finally {
    rl.close();
  }
}

/**
 * Start the router in the background (launchd on macOS, a detached process elsewhere).
 * `keepInstalled` starts an installed LaunchAgent as it is: `launch claude` from another checkout
 * must not repoint the user's service at itself.
 */
export async function ensureRouterRunning(
  config: Config,
  options: { keepInstalled?: boolean } = {},
): Promise<boolean> {
  if (await routerHealthy(config.listen.port)) return true;
  try {
    const entry = resolveServeEntry();
    if (process.platform !== "darwin") startBackground(entry);
    else if (options.keepInstalled && existsSync(servicePlistPath())) startService();
    else ensureService({ entry });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return false;
  }
  return waitForRouter(config.listen.port);
}

/** Tell a running router about a new mode, so it starts or stops Von right away. */
async function pushMode(config: Config, mode: BrainMode): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${config.listen.port}/api/brain-mode`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode }),
      signal: AbortSignal.timeout(3_000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export async function setMode(mode: BrainMode): Promise<Config> {
  const config = loadConfig() ?? parseConfig({});
  const next = { ...config, brainMode: mode };
  if (!(await pushMode(next, mode))) saveConfig(next);
  return next;
}

/** Install Von in this process, printing each step as it goes. */
export async function installVonWithProgress(config: Config): Promise<void> {
  if (isVonInstalled() && vonWeightsReady()) {
    console.log("  Von is already installed.");
    return;
  }
  const von = new VonManager(() => config);
  let lastStep: string | undefined;
  const timer = setInterval(() => {
    void von.status().then((status) => {
      if (status.step && status.step !== lastStep) {
        lastStep = status.step;
        console.log(`  … ${status.step}`);
      }
    });
  }, 500);
  try {
    await von.install();
  } finally {
    clearInterval(timer);
  }
  console.log("  Von is installed.");
}

export async function setupCommand(flags: Record<string, string>): Promise<void> {
  const yes = "yes" in flags || "y" in flags;
  console.log(`Jevo setup · ${osLabel()} (${process.arch}) · Node ${process.versions.node}\n`);

  const config = loadConfig() ?? parseConfig({});
  const hasJevKey = Boolean(
    getCredential(brainCredentialName("typesafe")) || process.env.TYPESAFE_API_KEY,
  );
  let mode: BrainMode;
  if (flags.mode === "online" || flags.mode === "offline") {
    mode = flags.mode;
  } else if (yes) {
    mode = config.brainMode;
  } else {
    console.log("How should Jevo decide which model answers each turn?");
    console.log("  online   Jev, TypeSafe's hosted decision model (needs a TypeSafe API key)");
    console.log("  offline  Von, an open-source decision model on this machine's CPU");
    console.log("           (no key, nothing leaves the machine; downloads ~3 GB once)");
    const suggested = config.brainMode === "offline" || !hasJevKey ? "offline" : "online";
    mode = (await ask(`Mode [online/offline] (${suggested}):`, ["online", "offline"], suggested)) as BrainMode;
  }
  console.log(`\nMode: ${mode}\n`);

  console.log("Checking this machine:");
  const checks = prerequisites(mode);
  for (const check of checks) {
    console.log(`  ${check.ok ? "✓" : check.required ? "✗" : "!"} ${check.name.padEnd(12)} ${check.detail}`);
  }
  const missing = checks.filter((check) => check.required && !check.ok);
  if (missing.length > 0) {
    console.error(`\nInstall ${missing.map((check) => check.name).join(" and ")} first, then rerun: jevo setup`);
    process.exitCode = 1;
    return;
  }

  if (mode === "offline") {
    console.log("\nInstalling Von (this takes a few minutes the first time):");
    try {
      await installVonWithProgress(config);
    } catch (error) {
      console.error(`\n${error instanceof Error ? error.message : String(error)}`);
      console.error("Setup stopped. Fix the above, then rerun: jevo setup --mode offline");
      process.exitCode = 1;
      return;
    }
  }

  const saved = { ...config, brainMode: mode };
  saveConfig(saved);
  console.log(`\nConfig: ${configPath()}`);

  console.log("\nInstalling the jevo and jevo-claude commands:");
  const shims = installShims(resolveServeEntry());
  console.log(`  ${shims.dir}`);
  if (shims.note) console.log(`  ${shims.note}`);

  console.log("\nStarting the router in the background:");
  const running = await ensureRouterRunning(saved);
  const url = `http://127.0.0.1:${saved.listen.port}/`;
  if (!running) {
    const status = backgroundStatus();
    console.error(`  The router did not answer on ${url}. Its log: ${status.logPath}`);
    process.exitCode = 1;
    return;
  }
  await pushMode(saved, mode);
  console.log(`  Dashboard: ${url}`);
  if (mode === "offline") console.log("  Von is starting next to it; the dashboard shows when it is ready.");

  console.log("\nNext:");
  if (saved.providers.length === 0) {
    console.log(`  • Add a model provider (your Anthropic key or Claude login) at ${url}providers`);
  }
  if (mode === "online" && !hasJevKey) {
    console.log(`  • Add your TypeSafe key under Providers → Routing brain at ${url}providers`);
    console.log("    (or switch to offline: jevo mode offline)");
  }
  console.log("  • Run Claude Code through Jevo:  jevo-claude");
  console.log("  • Switch the decision model any time:  jevo mode online | jevo mode offline");
}

export async function modeCommand(arg: string | undefined): Promise<void> {
  const config = loadConfig() ?? parseConfig({});
  if (arg !== "online" && arg !== "offline") {
    console.log(`mode: ${config.brainMode}`);
    console.log("usage: jevo mode online|offline");
    if (arg) process.exitCode = 1;
    return;
  }
  if (arg === "offline" && !(isVonInstalled() && vonWeightsReady())) {
    console.log("Offline mode runs Von on this machine. Installing it first:");
    try {
      await installVonWithProgress(config);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
      return;
    }
  }
  await setMode(arg);
  const live = await routerHealthy(config.listen.port);
  console.log(`mode: ${arg}${live ? " (the running router switched)" : " (used when the router starts)"}`);
}

export async function vonCommand(sub: string | undefined): Promise<void> {
  const config = loadConfig() ?? parseConfig({});
  const api = `http://127.0.0.1:${config.listen.port}/api`;
  if (sub === "install") {
    try {
      await installVonWithProgress(config);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      console.error(`Full log: ${vonLogPath()}`);
      process.exitCode = 1;
    }
    return;
  }
  if (sub === "start" || sub === "stop") {
    if (!(await routerHealthy(config.listen.port))) {
      console.error("The router is not running. Start it with: jevo");
      process.exitCode = 1;
      return;
    }
    const response = await fetch(`${api}/von/${sub}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    if (!response.ok) {
      console.error(`The router refused: HTTP ${response.status}`);
      process.exitCode = 1;
      return;
    }
    console.log(sub === "start" ? "Von is starting. Check: jevo von status" : "Von stopped.");
    return;
  }
  if (sub && sub !== "status") {
    console.log("usage: jevo von [status|install|start|stop]");
    process.exitCode = 1;
    return;
  }
  console.log(`mode:      ${config.brainMode}`);
  console.log(`installed: ${isVonInstalled() ? "yes" : "no"}`);
  console.log(`weights:   ${vonWeightsReady() ? "downloaded" : "not downloaded"}`);
  try {
    const response = await fetch(`${api}/brain-mode`, { signal: AbortSignal.timeout(2_000) });
    const body = (await response.json()) as { von?: { phase: string; step?: string; error?: string; log: string[] } };
    if (body.von) {
      console.log(`state:     ${body.von.phase}${body.von.step ? ` · ${body.von.step}` : ""}`);
      if (body.von.error) console.log(`error:     ${body.von.error}`);
      if (body.von.log.length > 0) console.log(`\n${body.von.log.slice(-10).join("\n")}`);
    }
  } catch {
    console.log("state:     router not running");
  }
}

