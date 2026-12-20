import { Cloud, Cpu, Loader2 } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { api, type BrainModeName, type BrainModeView } from "@/lib/api";
import { cn } from "@/lib/utils";

/**
 * Online / offline decision model, shared by the header switch and the cards: one poll for the
 * whole page, faster while Von is installing or starting.
 */
type Snapshot = { view?: BrainModeView; error?: string; busy: boolean };

let snapshot: Snapshot = { busy: false };
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | undefined;

function emit(next: Partial<Snapshot>): void {
  snapshot = { ...snapshot, ...next };
  for (const listener of listeners) listener();
}

function working(view?: BrainModeView): boolean {
  const phase = view?.von?.phase;
  return phase === "installing" || phase === "starting";
}

async function refresh(): Promise<void> {
  try {
    emit({ view: await api.brainMode(), error: undefined });
  } catch (cause) {
    emit({ error: cause instanceof Error ? cause.message : String(cause) });
  }
  schedule();
}

function schedule(): void {
  if (timer) clearTimeout(timer);
  if (listeners.size === 0) return;
  timer = setTimeout(() => void refresh(), working(snapshot.view) ? 1_500 : 10_000);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) void refresh();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timer) clearTimeout(timer);
  };
}

async function act(call: () => Promise<BrainModeView>): Promise<void> {
  emit({ busy: true, error: undefined });
  try {
    emit({ view: await call() });
  } catch (cause) {
    emit({ error: cause instanceof Error ? cause.message : String(cause) });
  } finally {
    emit({ busy: false });
    schedule();
  }
}

export function useBrainMode() {
  const state = useSyncExternalStore(subscribe, () => snapshot);
  return {
    ...state,
    setMode: (mode: BrainModeName) => act(() => api.setBrainMode(mode)),
    startVon: () => act(() => api.startVon()),
  };
}

function vonLabel(view?: BrainModeView): string {
  const von = view?.von;
  if (!von) return "Von";
  switch (von.phase) {
    case "running":
      return "Von ready";
    case "installing":
      return "Installing Von";
    case "starting":
      return "Starting Von";
    case "error":
      return "Von failed";
    default:
      return "Von stopped";
  }
}

/** The compact switch in the header, on every page. */
export function BrainModeSwitch() {
  const { view, busy, setMode } = useBrainMode();
  if (!view) return null;
  const offline = view.mode === "offline";
  const dot = offline
    ? view.von?.phase === "running"
      ? "bg-emerald-500"
      : view.von?.phase === "error"
        ? "bg-red-500"
        : "bg-amber-400"
    : view.online.ready
      ? "bg-emerald-500"
      : "bg-amber-400";
  const option = (mode: BrainModeName, label: string, Icon: typeof Cloud) => (
    <button
      type="button"
      onClick={() => view.mode !== mode && void setMode(mode)}
      disabled={busy}
      aria-pressed={view.mode === mode}
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors",
        view.mode === mode
          ? "bg-foreground text-background"
          : "text-muted-foreground hover:text-foreground",
      )}
    >
      <Icon className="size-3" />
      {label}
    </button>
  );
  return (
    <div className="flex items-center gap-2">
      <span
        className="hidden items-center gap-1.5 text-[11px] text-muted-foreground md:flex"
        title={offline ? vonLabel(view) : view.online.ready ? "Jev key set" : "No Jev key yet"}
      >
        <span className={cn("size-1.5 rounded-full", dot)} />
        {offline ? vonLabel(view) : view.online.ready ? "Jev ready" : "Jev key missing"}
      </span>
      <div
        role="group"
        aria-label="Decision model"
        className="flex items-center rounded-full border border-border p-0.5"
      >
        {option("online", "Online", Cloud)}
        {option("offline", "Offline", Cpu)}
      </div>
    </div>
  );
}

/** The full card: what each mode means, and Von's install / start progress. */
export function BrainModeCard({ className }: { className?: string }) {
  const { view, busy, error, setMode, startVon } = useBrainMode();
  const [showLog, setShowLog] = useState(false);
  const von = view?.von;
  const offline = view?.mode === "offline";
  const inProgress = working(view);
  useEffect(() => {
    if (von?.phase === "error") setShowLog(true);
  }, [von?.phase]);

  const choice = (mode: BrainModeName, title: string, body: string, Icon: typeof Cloud) => (
    <button
      type="button"
      onClick={() => view && view.mode !== mode && void setMode(mode)}
      disabled={busy || !view}
      aria-pressed={view?.mode === mode}
      className={cn(
        "flex flex-1 flex-col gap-1.5 rounded-2xl border p-4 text-left transition-colors",
        view?.mode === mode
          ? "border-foreground/60 bg-muted/60"
          : "border-border hover:border-foreground/30",
      )}
    >
      <span className="flex items-center gap-2 text-sm font-semibold">
        <Icon className="size-4" />
        {title}
        {view?.mode === mode ? (
          <span className="ml-auto text-[10px] font-medium tracking-[0.12em] text-muted-foreground uppercase">
            Active
          </span>
        ) : null}
      </span>
      <span className="text-xs leading-relaxed text-muted-foreground">{body}</span>
    </button>
  );

  return (
    <Card id="brain-mode" className={className}>
      <CardHeader>
        <CardTitle>Decision model</CardTitle>
        <CardDescription>
          Picks the model for every turn and the skill for every prompt. Switch any time; it applies
          to the next turn.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="flex flex-col gap-3 sm:flex-row">
          {choice(
            "online",
            "Online · Jev",
            "TypeSafe's hosted decision model. Needs a TypeSafe key under Routing brain below.",
            Cloud,
          )}
          {choice(
            "offline",
            "Offline · Von",
            "Open-source decision model on this machine's CPU. No key, nothing leaves the machine. Downloads ~3 GB once.",
            Cpu,
          )}
        </div>

        {view && !offline && !view.online.ready ? (
          <p className="text-xs text-amber-500">
            No Jev key yet: add one under Providers → Routing brain, or switch to offline.
          </p>
        ) : null}

        {offline && von ? (
          <div className="flex flex-col gap-2 rounded-2xl border border-border p-4">
            <div className="flex items-center gap-2 text-sm">
              {inProgress ? <Loader2 className="size-4 animate-spin" /> : null}
              <span className="font-medium">{vonLabel(view)}</span>
              {von.phase === "running" ? (
                <span className="text-xs text-muted-foreground">127.0.0.1:{von.port}</span>
              ) : null}
              <span className="ml-auto flex gap-2">
                {von.log.length > 0 ? (
                  <Button variant="ghost" size="xs" onClick={() => setShowLog(!showLog)}>
                    {showLog ? "Hide log" : "Show log"}
                  </Button>
                ) : null}
                {!inProgress && von.phase !== "running" ? (
                  <Button variant="outline" size="xs" onClick={() => void startVon()} disabled={busy}>
                    {von.installed && von.weightsReady ? "Start Von" : "Install & start Von"}
                  </Button>
                ) : null}
              </span>
            </div>
            {von.step ? <p className="text-xs text-muted-foreground">{von.step}…</p> : null}
            {von.error ? <p className="text-xs text-red-500">{von.error}</p> : null}
            {showLog && von.log.length > 0 ? (
              <pre className="max-h-48 overflow-auto rounded-lg bg-muted/50 p-3 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-muted-foreground">
                {von.log.join("\n")}
              </pre>
            ) : null}
          </div>
        ) : null}
        {error ? <p className="text-xs text-red-500">{error}</p> : null}
      </CardContent>
    </Card>
  );
}
