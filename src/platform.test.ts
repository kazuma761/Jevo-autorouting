import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { isBackgroundServe, stopCommandArgs } from "./background";
import { activeBrainPicksEffort, activeBrains, vonBrain } from "./brain";
import { claudeSpawnTarget, pickWindowsClaude } from "./claude-code";
import { parseConfig } from "./config";
import { skillRouterTarget } from "./skillroute";
import { buildShims, osLabel, pathHas, pathLine, shellRcFile, shimDir } from "./setup";
import {
  installPlan,
  parsePythonVersion,
  pythonCandidates,
  pythonInstallHint,
  pythonIsNewEnough,
  TORCH_CPU_INDEX,
  venvExecutable,
  vonServeArgs,
  VonManager,
  vonServeEnv,
} from "./von";

const entry = { node: "/usr/bin/node", entry: "/repo/dist/cli.mjs" };
const winEntry = { node: "C:\\Program Files\\nodejs\\node.exe", entry: "C:\\jevo\\dist\\cli.mjs" };

describe("operating system detection", () => {
  it("names the three supported systems", () => {
    expect(osLabel("darwin")).toBe("macOS");
    expect(osLabel("linux")).toBe("Linux");
    expect(osLabel("win32")).toBe("Windows");
    expect(osLabel("freebsd")).toBe("freebsd");
  });

  it("finds venv executables where each system puts them", () => {
    expect(venvExecutable("/v", "von", "linux")).toBe(join("/v", "bin", "von"));
    expect(venvExecutable("/v", "von", "darwin")).toBe(join("/v", "bin", "von"));
    expect(venvExecutable("/v", "python", "win32")).toBe(join("/v", "Scripts", "python.exe"));
  });

  it("looks for Python the way each system installs it", () => {
    expect(pythonCandidates("win32")[0]).toEqual(["py", "-3.13"]);
    expect(pythonCandidates("win32").flat()).not.toContain("python3.12");
    expect(pythonCandidates("linux")[0]).toEqual(["python3.13"]);
    expect(pythonCandidates("darwin")).toEqual(pythonCandidates("linux"));
    expect(pythonInstallHint("win32")).toContain("winget");
    expect(pythonInstallHint("darwin")).toContain("brew");
    expect(pythonInstallHint("linux")).toContain("apt");
  });

  it("accepts Python 3.12 and newer only", () => {
    expect(parsePythonVersion("3.12\n")).toEqual([3, 12]);
    expect(parsePythonVersion("Python 3.13.1")).toEqual([3, 13]);
    expect(parsePythonVersion("")).toBeUndefined();
    expect(pythonIsNewEnough([3, 12])).toBe(true);
    expect(pythonIsNewEnough([3, 13])).toBe(true);
    expect(pythonIsNewEnough([4, 0])).toBe(true);
    expect(pythonIsNewEnough([3, 11])).toBe(false);
    expect(pythonIsNewEnough([2, 7])).toBe(false);
    expect(pythonIsNewEnough(undefined)).toBe(false);
  });
});

describe("Von install plan", () => {
  it("uses CPU torch with a PyPI fallback on Linux and Windows", () => {
    for (const platform of ["linux", "win32"] as const) {
      const plan = installPlan({ venv: "/v", python: ["python3"], platform });
      const torch = plan.find((step) => step.step.startsWith("Installing torch"));
      expect(torch?.command).toContain(TORCH_CPU_INDEX);
      expect(torch?.fallback).toBeDefined();
      expect(torch?.fallback).not.toContain(TORCH_CPU_INDEX);
      expect(plan.at(-1)?.command.at(-1)).toBe("von-sdk");
    }
    const win = installPlan({ venv: "C:\\v", python: ["py", "-3.12"], platform: "win32" });
    expect(win[0]?.command).toEqual(["py", "-3.12", "-m", "venv", "C:\\v"]);
    expect(win[1]?.command[0]).toBe(join("C:\\v", "Scripts", "python.exe"));
  });

  it("uses the default torch wheel on macOS, which is CPU/MPS already", () => {
    const plan = installPlan({ venv: "/v", python: ["python3"], platform: "darwin" });
    const torch = plan.find((step) => step.step.startsWith("Installing torch"));
    expect(torch?.command).not.toContain(TORCH_CPU_INDEX);
    expect(torch?.fallback).toBeUndefined();
  });

  it("lets uv bring its own Python, else needs one", () => {
    const plan = installPlan({ venv: "/v", uv: true, platform: "linux" });
    expect(plan[0]?.command.slice(0, 4)).toEqual(["uv", "venv", "--python", "3.12"]);
    expect(plan.some((step) => step.command.includes("pip") && step.command[0] === "uv")).toBe(true);
    expect(() => installPlan({ venv: "/v", platform: "linux" })).toThrow(/Python/);
  });

  it("runs Von on loopback, CPU only, with its own key and no open CORS", () => {
    const config = parseConfig({});
    expect(vonServeArgs(config)).toEqual([
      "serve",
      "--host",
      "127.0.0.1",
      "--port",
      "8100",
      "--device",
      "cpu",
    ]);
    const env = vonServeEnv(config, "k", { PATH: "/bin" });
    expect(env.VON_API_KEY).toBe("k");
    expect(env.CUDA_VISIBLE_DEVICES).toBe("");
    expect(env.VON_CORS_ORIGINS).toBe("http://127.0.0.1:8100");
    const gpu = vonServeEnv(parseConfig({ von: { device: "auto" } }), "k", {});
    expect(gpu.CUDA_VISIBLE_DEVICES).toBeUndefined();
  });
});

describe("launchers per system", () => {
  it("installs per-user, without admin rights", () => {
    expect(shimDir("linux", {}, "/home/a")).toBe(join("/home/a", ".local", "bin"));
    expect(shimDir("darwin", {}, "/Users/a")).toBe(join("/Users/a", ".local", "bin"));
    expect(shimDir("win32", { LOCALAPPDATA: "C:\\Users\\a\\AppData\\Local" }, "C:\\Users\\a")).toBe(
      join("C:\\Users\\a\\AppData\\Local", "Jevo", "bin"),
    );
  });

  it("writes sh launchers on macOS and Linux", () => {
    const shims = buildShims(entry, "linux");
    expect(shims.map((shim) => shim.name)).toEqual(["jevo", "jevo-claude"]);
    expect(shims[0]?.content.startsWith("#!/bin/sh\n")).toBe(true);
    expect(shims[1]?.content).toContain("launch claude --model jevo/auto \"$@\"");
    expect(shims[1]?.content).toContain("CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT=1");
    // A path with a quote stays one argument.
    const odd = buildShims({ node: "/o'k/node", entry: "/e" }, "darwin");
    expect(odd[0]?.content).toContain("'/o'\\''k/node'");
  });

  it("writes .cmd launchers with CRLF on Windows", () => {
    const shims = buildShims(winEntry, "win32");
    expect(shims.map((shim) => shim.name)).toEqual(["jevo.cmd", "jevo-claude.cmd"]);
    expect(shims[0]?.content).toBe(`@echo off\r\n"${winEntry.node}" "${winEntry.entry}" %*\r\n`);
    expect(shims[1]?.content).toContain("set CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT=1\r\n");
    expect(shims[1]?.content).toContain("launch claude --model jevo/auto %*");
  });

  it("checks PATH with each system's separator and case rules", () => {
    expect(pathHas("/home/a/.local/bin", "/usr/bin:/home/a/.local/bin/", "linux")).toBe(true);
    expect(pathHas("/home/a/.local/bin", "/usr/bin", "linux")).toBe(false);
    expect(pathHas("C:\\Users\\A\\Jevo\\bin", "C:\\Windows;c:\\users\\a\\jevo\\bin\\", "win32")).toBe(true);
  });

  it("adds PATH to the shell the user actually runs", () => {
    expect(shellRcFile({ SHELL: "/bin/zsh" }, "/h")).toBe(join("/h", ".zshrc"));
    expect(shellRcFile({ SHELL: "/bin/bash" }, "/h")).toBe(join("/h", ".bashrc"));
    expect(shellRcFile({}, "/h")).toBe(join("/h", ".bashrc"));
    const fish = shellRcFile({ SHELL: "/usr/bin/fish" }, "/h");
    expect(fish).toBe(join("/h", ".config", "fish", "config.fish"));
    expect(pathLine("/h/.local/bin", fish)).toBe('fish_add_path "/h/.local/bin"');
    expect(pathLine("/h/.local/bin", "/h/.zshrc")).toBe('export PATH="/h/.local/bin:$PATH"');
  });
});

describe("starting Claude Code on each system", () => {
  it("prefers claude.exe, then the npm .cmd, on Windows", () => {
    expect(
      pickWindowsClaude([
        "C:\\npm\\claude",
        "C:\\npm\\claude.cmd",
        "C:\\Users\\a\\.local\\bin\\claude.exe",
      ]),
    ).toBe("C:\\Users\\a\\.local\\bin\\claude.exe");
    expect(pickWindowsClaude(["C:\\npm\\claude", "C:\\npm\\claude.cmd"])).toBe("C:\\npm\\claude.cmd");
    expect(pickWindowsClaude([])).toBeUndefined();
  });

  it("runs the npm shim's cli.js through Node, so --settings JSON keeps its quotes", () => {
    const cli = "C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js";
    const target = claudeSpawnTarget("C:\\npm\\claude.cmd", "win32", (path) => path === cli);
    expect(target).toEqual({ command: process.execPath, prefix: [cli] });
    // No cli.js beside the shim: a shell is the only way left.
    expect(claudeSpawnTarget("C:\\npm\\claude.cmd", "win32", () => false).shell).toBe(true);
    expect(claudeSpawnTarget("C:\\x\\claude.exe", "win32")).toEqual({
      command: "C:\\x\\claude.exe",
      prefix: [],
    });
  });

  it("starts the binary as is on macOS and Linux", () => {
    expect(claudeSpawnTarget("/usr/local/bin/claude", "darwin")).toEqual({
      command: "/usr/local/bin/claude",
      prefix: [],
    });
    expect(claudeSpawnTarget("/home/a/.local/bin/claude", "linux").shell).toBeUndefined();
  });
});

describe("online and offline decision model", () => {
  it("defaults to online and keeps the configured brains", () => {
    const config = parseConfig({ routing: { brains: [{ channel: "typesafe" }] } });
    expect(config.brainMode).toBe("online");
    expect(activeBrains(config).map((brain) => brain.channel)).toEqual(["typesafe"]);
    expect(activeBrainPicksEffort(config)).toBe(true);
  });

  it("routes with Von alone offline, on the configured port, without effort picks", () => {
    const config = parseConfig({
      brainMode: "offline",
      von: { port: 8200 },
      routing: { brains: [{ channel: "typesafe" }] },
    });
    expect(activeBrains(config)).toEqual([vonBrain(config)]);
    expect(activeBrains(config)[0]?.baseUrl).toBe("http://127.0.0.1:8200/v1/systemone");
    expect(activeBrains(config)[0]?.model).toBe("von-latest");
    expect(activeBrainPicksEffort(config)).toBe(false);
    // The online brains are kept for switching back.
    expect(config.routing.brains.map((brain) => brain.channel)).toEqual(["typesafe"]);
  });

  it("rejects unknown modes and bad ports", () => {
    expect(parseConfig({ brainMode: "local" }).brainMode).toBe("online");
    expect(parseConfig({ von: { port: 70_000 } }).von.port).toBe(8100);
    expect(parseConfig({ von: { device: " " } }).von.device).toBe("cpu");
  });

  it("sends skill routing to Von with Von's key offline, to TypeSafe with its key online", () => {
    const keys: Record<string, string> = { "brain:von": "von-key", "brain:typesafe": "ts-key" };
    const credential = (name: string) => keys[name];
    const offline = parseConfig({ brainMode: "offline", von: { port: 8100 } });
    expect(skillRouterTarget({}, offline, credential)).toEqual({
      baseUrl: "http://127.0.0.1:8100",
      key: "von-key",
    });
    expect(skillRouterTarget({}, parseConfig({}), credential)).toEqual({ key: "ts-key" });
    // The TypeSafe key never goes to Von.
    expect(skillRouterTarget({ TYPESAFE_API_KEY: "env-ts" }, offline, () => undefined).key).toBeUndefined();
    expect(skillRouterTarget({ TYPESAFE_API_KEY: "env-ts" }, null, credential)).toEqual({ key: "env-ts" });
  });
});

describe("background router pid file", () => {
  it("tells the router from an unrelated process that reused its pid", () => {
    const cmdline = (args: string[]) => () => args.join("\0") + "\0";
    const pid = process.pid;
    expect(
      isBackgroundServe(pid, "linux", cmdline(["/usr/bin/node", "/repo/dist/cli.mjs", "serve", "--foreground"])),
    ).toBe(true);
    expect(isBackgroundServe(pid, "linux", cmdline(["/usr/sbin/sshd", "-D"]))).toBe(false);
    expect(isBackgroundServe(pid, "darwin", cmdline(["anything"]))).toBe(true);
    const gone = () => {
      throw Object.assign(new Error("gone"), { code: "ENOENT" });
    };
    expect(isBackgroundServe(pid, "linux", gone)).toBe(false);
    const hidden = () => {
      throw Object.assign(new Error("hidden"), { code: "EACCES" });
    };
    expect(isBackgroundServe(pid, "linux", hidden)).toBe(true);
  });

  it("treats a pid that no longer exists as not running", () => {
    expect(isBackgroundServe(2 ** 22 + 12345, "linux", () => "serve\0--foreground\0")).toBe(false);
  });
});

describe("stopping the background router on Windows", () => {
  it("ends the whole process tree so Von stops with the router", () => {
    expect(stopCommandArgs(4321)).toEqual(["/pid", "4321", "/T", "/F"]);
  });
});

describe("Von start status", () => {
  it("reports starting at once, before any install or spawn", async () => {
    const previous = process.env.JEVO_VON_DIR;
    process.env.JEVO_VON_DIR = join(process.cwd(), ".tmp-von-start-test");
    try {
      const von = new VonManager(() => parseConfig({ brainMode: "offline" }));
      const run = von.start();
      // Read before yielding, and stop before the start body runs, so nothing installs.
      const status = von.status();
      von.stop();
      expect((await status).phase).toBe("starting");
      await run;
      expect((await von.status()).phase).toBe("not-installed");
    } finally {
      if (previous === undefined) delete process.env.JEVO_VON_DIR;
      else process.env.JEVO_VON_DIR = previous;
    }
  });
});
