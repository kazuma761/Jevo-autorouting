/**
 * `jevonian skillroute`: the UserPromptSubmit (and post-compaction SessionStart) hook that
 * `launch claude` installs for its session. It runs jev-skill-router
 * (https://github.com/shimo4228/jev-skill-router), which asks Jev which installed skill fits
 * the prompt and loads that skill's SKILL.md into the turn, once per session (see
 * `scripts/jevo_session.py` there for the review after compaction or every 20 prompts).
 *
 * The router is a separate Python project, vendored under `vendor/jev-skill-router` (see
 * VENDORED.md there); this command only supplies what it needs from Jevo: the
 * TypeSafe key stored for the routing brain, passed to the router process alone so it never
 * enters Claude Code's environment, where its tools could read it. Model routing is untouched.
 *
 * Like the router itself, this fails open: a missing router, key or Python ends with exit 0
 * and no output, because a hook that blocks a prompt is worse than one that says nothing.
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

import { brainCredentialName } from "./brain";
import { loadConfig } from "./config";
import { getCredential } from "./credentials";
import { dataDir } from "./paths";
import { venvExecutable, vonVenvDir } from "./von";

/**
 * The router's hook script: `JEVO_SKILL_ROUTER_DIR`, else the vendored copy in this repo, else
 * a `jev-skill-router` checkout beside the repo.
 */
export function skillRouterScript(
  env: NodeJS.ProcessEnv = process.env,
  cli = process.argv[1],
): string | undefined {
  const override = env.JEVO_SKILL_ROUTER_DIR?.trim();
  let roots: string[];
  if (override) {
    roots = [override];
  } else {
    try {
      // <repo>/dist/cli.mjs -> <repo>
      const repo = dirname(dirname(realpathSync(cli ?? "")));
      roots = [join(repo, "vendor", "jev-skill-router"), join(dirname(repo), "jev-skill-router")];
    } catch {
      return undefined;
    }
  }
  return roots.map((root) => join(root, "scripts", "route.py")).find((path) => existsSync(path));
}

/** Environment for the router process: inject by default, Jevo's TypeSafe key, Jevo's log. */
export function skillRouterEnv(env: NodeJS.ProcessEnv, key: string | undefined): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = {
    ...env,
    JEV_ROUTER: env.JEV_ROUTER?.trim() || "inject",
    JEV_ROUTER_LOG: env.JEV_ROUTER_LOG?.trim() || join(dataDir(), "skill-decisions.jsonl"),
    // Two Jev calls over ~120 skills take 2.5-3.2 s; the router's 3 s default dropped good picks.
    // Stays under HOOK_TIMEOUT_MS (6 s) and the hook's own 8 s timeout.
    JEV_ROUTER_INJECT_BUDGET_S: env.JEV_ROUTER_INJECT_BUDGET_S?.trim() || "5",
    // The router's advisory hint was followed ~5% of the time; tell Claude to load the skill.
    // JEV_ROUTER_HINT=suggest restores the advisory wording.
    JEV_ROUTER_HINT: env.JEV_ROUTER_HINT?.trim() || "directive",
    // One short line per skill for Jev to rank on (editable), and which skill each session holds.
    JEV_ROUTER_INDEX: env.JEV_ROUTER_INDEX?.trim() || join(dataDir(), "skills-index.json"),
    JEV_ROUTER_STATE_DIR: skillSessionsDir(env),
  };
  // The router only speaks to api.typesafe.ai; a base URL meant for another tool must not leak in.
  delete next.TYPESAFE_BASE_URL;
  // Opt-in local Von: jev_client still refuses any host but api.typesafe.ai or loopback. Von on
  // CPU is only fast and sure on a short request and a short menu, hence the short recipe.
  const local = env.JEVO_SKILL_ROUTER_BASE_URL?.trim();
  if (local) {
    next.TYPESAFE_BASE_URL = local;
    next.JEV_ROUTER_RECIPE = "short";
  }
  // python.org's macOS Python ships without root certificates until "Install Certificates" is
  // run, so every HTTPS call fails CERTIFICATE_VERIFY_FAILED; the system bundle fixes that.
  if (!next.SSL_CERT_FILE && existsSync(MACOS_CERT_BUNDLE)) next.SSL_CERT_FILE = MACOS_CERT_BUNDLE;
  if (key) next.TYPESAFE_API_KEY = key;
  return next;
}

const HOOK_TIMEOUT_MS = 6_000;

function skillSessionsDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.JEV_ROUTER_STATE_DIR?.trim() || join(dataDir(), "skill-sessions");
}

/** The skill the router loaded into a Claude Code session, for the status line. */
export function loadedSkill(sessionId: string | undefined): string | undefined {
  if (!sessionId || !/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) return undefined;
  try {
    const state = JSON.parse(
      readFileSync(join(skillSessionsDir(), `${sessionId}.json`), "utf8"),
    ) as { loaded?: unknown };
    return typeof state.loaded === "string" ? state.loaded : undefined;
  } catch {
    return undefined;
  }
}
const MACOS_CERT_BUNDLE = "/etc/ssl/cert.pem";

/**
 * Where the skill router asks, and with which key. Offline mode (or an explicit
 * `JEVO_SKILL_ROUTER_BASE_URL`) sends it to the local Von with Von's own key; online mode
 * sends it to TypeSafe with the brain's key. The TypeSafe key never goes to Von and back.
 */
export function skillRouterTarget(
  env: NodeJS.ProcessEnv,
  config: { brainMode: string; von: { port: number } } | null,
  credential: (name: string) => string | undefined = getCredential,
): { baseUrl?: string; key?: string } {
  const explicit = env.JEVO_SKILL_ROUTER_BASE_URL?.trim();
  const local =
    explicit || (config?.brainMode === "offline" ? `http://127.0.0.1:${config.von.port}` : "");
  if (local) {
    return { baseUrl: local, key: env.VON_API_KEY?.trim() || credential(brainCredentialName("von")) };
  }
  return {
    key: env.TYPESAFE_API_KEY?.trim() || credential(brainCredentialName("typesafe")),
  };
}

/**
 * The Python that runs the router: Von's own environment when it is installed (3.12+, known
 * good), else `python3`, or on Windows `python` / `py`, where `python3` is often a Store stub.
 */
export function routerPython(platform: NodeJS.Platform = process.platform): string {
  const venv = venvExecutable(vonVenvDir(), "python", platform);
  if (existsSync(venv)) return venv;
  if (platform !== "win32") return "python3";
  for (const candidate of ["python", "py"]) {
    const run = spawnSync(candidate, ["--version"], { stdio: "ignore", windowsHide: true });
    if (run.status === 0) return candidate;
  }
  return "python";
}

export async function skillRouteCommand(): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  const script = skillRouterScript();
  if (!script) return;
  let config: ReturnType<typeof loadConfig> = null;
  try {
    config = loadConfig();
  } catch {
    // A broken config must not block the prompt; route online with what the env gives.
  }
  const target = skillRouterTarget(process.env, config);
  if (!target.key) return;
  const env = target.baseUrl
    ? { ...process.env, JEVO_SKILL_ROUTER_BASE_URL: target.baseUrl }
    : process.env;

  const out = await runRouter(script, Buffer.concat(chunks), skillRouterEnv(env, target.key));
  if (out) process.stdout.write(out);
}

/** The router's stdout on a clean exit, else nothing: a crash, hang or missing Python stays silent. */
export function runRouter(
  script: string,
  input: Buffer,
  env: NodeJS.ProcessEnv,
  timeoutMs = HOOK_TIMEOUT_MS,
  python = routerPython(),
): Promise<Buffer | undefined> {
  return new Promise((resolve) => {
    const child = spawn(python, [script], {
      env,
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    });
    const out: Buffer[] = [];
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.on("error", () => {
      clearTimeout(timer);
      resolve(undefined);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? Buffer.concat(out) : undefined);
    });
    child.stdin.on("error", () => {}); // a router that exits without reading must not crash the hook
    child.stdin.end(input);
  });
}
