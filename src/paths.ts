import { homedir } from "node:os";
import { dirname, join } from "node:path";

const home = homedir();

export function configPath(): string {
  if (process.env.JEVO_CONFIG) return process.env.JEVO_CONFIG;
  const base = process.env.XDG_CONFIG_HOME ?? join(home, ".config");
  return join(base, "jevo", "config.json");
}

export function tunnelStatePath(): string {
  if (process.env.JEVO_TUNNEL_STATE) return process.env.JEVO_TUNNEL_STATE;
  return join(dirname(configPath()), "tunnel-state.json");
}

export function tunnelLogPath(): string {
  if (process.env.JEVO_TUNNEL_LOG) return process.env.JEVO_TUNNEL_LOG;
  return join(dataDir(), "tunnel.log");
}

export function browserStatePath(): string {
  if (process.env.JEVO_BROWSER_STATE) return process.env.JEVO_BROWSER_STATE;
  return join(dirname(configPath()), "browser-state.json");
}

export function dataDir(): string {
  if (process.env.JEVO_DATA_DIR) return process.env.JEVO_DATA_DIR;
  const base = process.env.XDG_DATA_HOME ?? join(home, ".local", "share");
  return join(base, "jevo");
}

export function updateStatePath(): string {
  if (process.env.JEVO_UPDATE_STATE) return process.env.JEVO_UPDATE_STATE;
  return join(dataDir(), "update.json");
}

export function ledgerPath(): string {
  if (process.env.JEVO_LEDGER) return process.env.JEVO_LEDGER;
  return join(dataDir(), "ledger.jsonl");
}

export function serveLogPath(): string {
  if (process.env.JEVO_SERVE_LOG) return process.env.JEVO_SERVE_LOG;
  return join(dataDir(), "serve.log");
}

export function leaderboardPath(): string {
  if (process.env.JEVO_LEADERBOARD) return process.env.JEVO_LEADERBOARD;
  return join(dataDir(), "leaderboard.json");
}

export function modelSyncStatePath(): string {
  if (process.env.JEVO_MODEL_SYNC_STATE) return process.env.JEVO_MODEL_SYNC_STATE;
  return join(dataDir(), "model-sync.json");
}
