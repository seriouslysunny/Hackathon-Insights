import path from "node:path";
import { fileURLToPath } from "node:url";
import { logger } from "../logger";
import { runInvestigation } from "../agents/orchestrator";
import type { StreamEvent } from "../agents/types";
import { publish, closeChannel } from "./events";
import { LocalDbTracker } from "./tracker";
import {
  loadWorkflow,
  watchWorkflow,
  WorkflowParseError,
  type WorkflowHolder,
} from "./workflow";
import type {
  IssueCandidate,
  OrchestratorTotals,
  RetryEntry,
  RunningEntry,
  Workflow,
} from "./types";

export interface DaemonHandle {
  stop(): Promise<void>;
  triggerTick(): void;
  snapshot(): DaemonSnapshot;
  snapshotForInvestigation(id: string): InvestigationSnapshot | null;
  requestCancel(investigationId: string): boolean;
}

export interface DaemonSnapshot {
  generatedAt: string;
  counts: { running: number; retrying: number };
  running: Array<{
    issueId: string;
    identifier: string;
    state: string;
    attempt: number;
    startedAt: string;
    lastEventAt: string | null;
    lastEvent: string | null;
    lastMessage: string | null;
    agentStep: string | null;
    tokens: { input: number; output: number; total: number };
  }>;
  retrying: Array<{
    issueId: string;
    identifier: string;
    attempt: number;
    dueAt: string;
    error: string | null;
  }>;
  totals: OrchestratorTotals;
  workflow: { loadedAt: string; filePath: string };
}

export interface InvestigationSnapshot {
  investigationId: string;
  status: "running" | "retrying" | "idle";
  running?: DaemonSnapshot["running"][number];
  retry?: DaemonSnapshot["retrying"][number];
}

interface InternalState {
  running: Map<string, RunningEntry>;
  claimed: Set<string>;
  retryAttempts: Map<string, RetryEntry>;
  recentlyExited: Set<string>;
  totals: OrchestratorTotals;
}

const DEFAULT_WORKFLOW_FILENAME = "WORKFLOW.md";

function resolveWorkflowPath(): string {
  const explicit = process.env["SYMPHONY_WORKFLOW_PATH"];
  if (explicit) return path.resolve(explicit);
  const fileFromUrl = (() => {
    try {
      return fileURLToPath(import.meta.url);
    } catch {
      return null;
    }
  })();
  const here = fileFromUrl
    ? path.dirname(fileFromUrl)
    : process.cwd();
  // Look for WORKFLOW.md alongside the dist/ output (artifacts/api-server/).
  const candidates = [
    path.resolve(here, "..", DEFAULT_WORKFLOW_FILENAME),
    path.resolve(here, "..", "..", DEFAULT_WORKFLOW_FILENAME),
    path.resolve(process.cwd(), DEFAULT_WORKFLOW_FILENAME),
  ];
  return candidates[0] ?? candidates[2] ?? DEFAULT_WORKFLOW_FILENAME;
}

export async function startDaemon(opts?: {
  workflowPath?: string;
}): Promise<DaemonHandle> {
  const workflowPath = opts?.workflowPath ?? resolveWorkflowPath();

  let workflowHolder: WorkflowHolder;
  try {
    workflowHolder = await watchWorkflow(workflowPath, (next) => {
      logger.info(
        {
          interval: next.config.pollingIntervalMs,
          concurrency: next.config.agent.maxConcurrent,
        },
        "applied new workflow config",
      );
      // Reschedule the next tick at the (possibly new) interval. In-flight
      // workers are not interrupted — Symphony §6.2 allows that.
      reschedule();
    });
  } catch (err) {
    if (err instanceof WorkflowParseError) {
      logger.error(
        { code: err.code, message: err.message, workflowPath },
        "failed to load WORKFLOW.md at startup",
      );
    }
    throw err;
  }

  const tracker = new LocalDbTracker();
  const state: InternalState = {
    running: new Map(),
    claimed: new Set(),
    retryAttempts: new Map(),
    recentlyExited: new Set(),
    totals: { inputTokens: 0, outputTokens: 0, totalTokens: 0, secondsRunning: 0 },
  };

  let stopped = false;
  let tickTimer: NodeJS.Timeout | null = null;
  let inFlightTick = false;

  const reschedule = () => {
    if (tickTimer) clearTimeout(tickTimer);
    if (stopped) return;
    const wf = workflowHolder.get();
    tickTimer = setTimeout(runTick, wf.config.pollingIntervalMs);
  };

  const runTick = async () => {
    if (stopped) return;
    if (inFlightTick) {
      reschedule();
      return;
    }
    inFlightTick = true;
    try {
      await tick(state, tracker, workflowHolder.get());
    } catch (err) {
      logger.error({ err: (err as Error).message }, "tick error");
    } finally {
      inFlightTick = false;
      reschedule();
    }
  };

  // Immediate first tick.
  setImmediate(runTick);

  return {
    stop: async () => {
      stopped = true;
      if (tickTimer) clearTimeout(tickTimer);
      workflowHolder.stop();
      // Cancel any in-flight runs cooperatively.
      for (const entry of state.running.values()) entry.abort.abort();
    },
    triggerTick: () => {
      if (tickTimer) clearTimeout(tickTimer);
      setImmediate(runTick);
    },
    snapshot: () => buildSnapshot(state, workflowHolder.get()),
    snapshotForInvestigation: (id) => investigationSnapshot(state, id),
    requestCancel: (id) => {
      const entry = state.running.get(id);
      if (entry) {
        entry.abort.abort();
        publishLifecycle(id, "cancelled", entry.attempt);
        return true;
      }
      const retry = state.retryAttempts.get(id);
      if (retry) {
        clearTimeout(retry.timer);
        state.retryAttempts.delete(id);
        state.claimed.delete(id);
        publishLifecycle(id, "cancelled", retry.attempt);
        return true;
      }
      return false;
    },
  };
}

async function tick(
  state: InternalState,
  tracker: LocalDbTracker,
  workflow: Workflow,
): Promise<void> {
  await reconcile(state, tracker, workflow);

  if (state.claimed.size >= workflow.config.agent.maxConcurrent) {
    return;
  }

  let candidates: IssueCandidate[];
  try {
    candidates = await tracker.fetchCandidates(workflow.config.tracker.activeStates);
  } catch (err) {
    logger.warn({ err: (err as Error).message }, "tracker fetch failed");
    return;
  }

  // Symphony §8.2 sort: by createdAt ascending (oldest first), then id.
  candidates.sort((a, b) => {
    const t = a.createdAt.getTime() - b.createdAt.getTime();
    if (t !== 0) return t;
    return a.id.localeCompare(b.id);
  });

  for (const candidate of candidates) {
    if (state.running.size >= workflow.config.agent.maxConcurrent) break;
    if (state.claimed.has(candidate.id)) continue;
    if (!isDispatchableState(candidate.state, workflow)) continue;
    const perStateLimit =
      workflow.config.agent.maxConcurrentByState[candidate.state.toLowerCase()];
    if (perStateLimit !== undefined) {
      const inState = countInState(state.running, candidate.state);
      if (inState >= perStateLimit) continue;
    }
    void dispatch(state, tracker, workflow, candidate, 0, null);
  }
}

function isDispatchableState(state: string, workflow: Workflow): boolean {
  return workflow.config.tracker.activeStates.includes(state);
}

function countInState(
  running: Map<string, RunningEntry>,
  state: string,
): number {
  let n = 0;
  for (const e of running.values()) if (e.state === state) n++;
  return n;
}

async function reconcile(
  state: InternalState,
  tracker: LocalDbTracker,
  workflow: Workflow,
): Promise<void> {
  // Stall detection (Symphony §8.5 Part A)
  const stallTimeout = workflow.config.agent.stallTimeoutMs;
  if (stallTimeout > 0) {
    const now = Date.now();
    for (const entry of state.running.values()) {
      const elapsed = now - entry.lastEventAt;
      if (elapsed > stallTimeout) {
        logger.warn(
          { id: entry.issueId, elapsedMs: elapsed },
          "investigation appears stalled; aborting",
        );
        publishLifecycle(entry.issueId, "stalled", entry.attempt);
        entry.abort.abort();
      }
    }
  }

  // State refresh (Symphony §8.5 Part B)
  const ids = Array.from(state.running.keys());
  if (ids.length === 0) return;
  try {
    const refreshed = await tracker.fetchStatesByIds(ids);
    const stateById = new Map(refreshed.map((r) => [r.id, r.state]));
    for (const entry of state.running.values()) {
      const fresh = stateById.get(entry.issueId);
      if (!fresh) continue;
      entry.state = fresh;
      if (workflow.config.tracker.terminalStates.includes(fresh)) {
        // Tracker says terminal — terminate the worker.
        logger.info(
          { id: entry.issueId, state: fresh },
          "tracker shows terminal state; aborting in-flight run",
        );
        publishLifecycle(entry.issueId, "cancelled", entry.attempt);
        entry.abort.abort();
      }
    }
  } catch (err) {
    logger.warn(
      { err: (err as Error).message },
      "reconcile state refresh failed; keeping workers running",
    );
  }
}

async function dispatch(
  state: InternalState,
  tracker: LocalDbTracker,
  workflow: Workflow,
  candidate: IssueCandidate,
  attempt: number,
  retrySource: RetryEntry | null,
): Promise<void> {
  state.claimed.add(candidate.id);
  if (retrySource) state.retryAttempts.delete(candidate.id);

  const abort = new AbortController();
  const entry: RunningEntry = {
    issueId: candidate.id,
    identifier: candidate.identifier,
    state: candidate.state,
    attempt,
    startedAt: Date.now(),
    lastEventAt: Date.now(),
    lastEventName: null,
    lastMessage: null,
    abort,
    tokens: { input: 0, output: 0, total: 0 },
    agentStep: null,
  };
  state.running.set(candidate.id, entry);

  publishLifecycle(candidate.id, "running", attempt);
  publish(candidate.id, {
    type: "log",
    message: `dispatched (attempt ${attempt + 1}/${workflow.config.agent.maxAttempts})`,
  });

  try {
    await tracker.markRunning(candidate.id);
  } catch (err) {
    logger.warn(
      { err: (err as Error).message, id: candidate.id },
      "failed to mark running; continuing",
    );
  }

  const sink = (e: StreamEvent) => {
    entry.lastEventAt = Date.now();
    entry.lastEventName = e.type;
    if (e.type === "agent_start") entry.agentStep = e.agent;
    else if (e.type === "agent_end" || e.type === "agent_error")
      entry.agentStep = null;
    if (e.type === "log") entry.lastMessage = e.message;
    if (e.type === "summary") entry.lastMessage = e.summary;
    publish(candidate.id, e);
  };

  try {
    await runInvestigation({
      investigationId: candidate.id,
      query: candidate.query,
      scope: candidate.scope as never,
      sink,
      workflow,
      attempt,
      signal: abort.signal,
      onUsage: (u) => {
        entry.tokens.input += u.input;
        entry.tokens.output += u.output;
        entry.tokens.total += u.total;
        state.totals.inputTokens += u.input;
        state.totals.outputTokens += u.output;
        state.totals.totalTokens += u.total;
        sink({
          type: "usage",
          input: u.input,
          output: u.output,
          total: u.total,
          ...(entry.agentStep ? { agent: entry.agentStep } : {}),
        });
      },
    });

    onWorkerExit(state, tracker, workflow, candidate.id, "normal");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const aborted = abort.signal.aborted;
    if (aborted) {
      try {
        await tracker.markCancelled(candidate.id);
      } catch {
        // best effort
      }
      publishLifecycle(candidate.id, "cancelled", attempt, message);
      onWorkerExit(state, tracker, workflow, candidate.id, "cancelled");
    } else {
      onWorkerExit(state, tracker, workflow, candidate.id, "failed", message);
    }
  }
}

function onWorkerExit(
  state: InternalState,
  tracker: LocalDbTracker,
  workflow: Workflow,
  id: string,
  reason: "normal" | "failed" | "cancelled",
  errorMessage?: string,
): void {
  const entry = state.running.get(id);
  if (entry) {
    state.totals.secondsRunning += (Date.now() - entry.startedAt) / 1000;
    state.running.delete(id);
  }

  if (reason === "normal") {
    state.recentlyExited.add(id);
    capRecentlyExited(state);
    state.claimed.delete(id);
    closeChannel(id);
    return;
  }

  if (reason === "cancelled") {
    state.claimed.delete(id);
    closeChannel(id);
    return;
  }

  // failed
  const nextAttempt = (entry?.attempt ?? 0) + 1;
  if (nextAttempt >= workflow.config.agent.maxAttempts) {
    logger.warn(
      { id, attempt: nextAttempt, error: errorMessage },
      "max attempts reached; marking failed",
    );
    void tracker
      .markFailed(id, errorMessage ?? "max attempts reached")
      .catch(() => {});
    publishLifecycle(
      id,
      "failed",
      nextAttempt,
      errorMessage ?? "max attempts reached",
    );
    state.claimed.delete(id);
    closeChannel(id);
    return;
  }

  scheduleRetry(state, tracker, workflow, id, nextAttempt, errorMessage ?? null, entry);
}

function scheduleRetry(
  state: InternalState,
  tracker: LocalDbTracker,
  workflow: Workflow,
  id: string,
  attempt: number,
  error: string | null,
  prevEntry: RunningEntry | undefined,
): void {
  const cap = workflow.config.agent.maxRetryBackoffMs;
  const delay = Math.min(10_000 * Math.pow(2, attempt - 1), cap);
  const dueAt = Date.now() + delay;

  const timer = setTimeout(async () => {
    state.retryAttempts.delete(id);
    try {
      const refreshed = await tracker.fetchStatesByIds([id]);
      const row = refreshed[0];
      if (!row) {
        state.claimed.delete(id);
        closeChannel(id);
        return;
      }
      if (workflow.config.tracker.terminalStates.includes(row.state)) {
        state.claimed.delete(id);
        closeChannel(id);
        return;
      }
      // Re-fetch the full candidate (need query + scope).
      const candidates = await tracker.fetchCandidates(
        workflow.config.tracker.activeStates,
      );
      const candidate = candidates.find((c) => c.id === id);
      if (!candidate) {
        state.claimed.delete(id);
        closeChannel(id);
        return;
      }
      // No slot available — push another retry round.
      if (state.running.size >= workflow.config.agent.maxConcurrent) {
        scheduleRetry(state, tracker, workflow, id, attempt + 1, "no slot", prevEntry);
        return;
      }
      await dispatch(state, tracker, workflow, candidate, attempt, null);
    } catch (err) {
      logger.warn(
        { err: (err as Error).message, id },
        "retry timer firing failed",
      );
      // Rotate to next attempt.
      scheduleRetry(state, tracker, workflow, id, attempt + 1, "retry poll failed", prevEntry);
    }
  }, delay);

  state.retryAttempts.set(id, {
    issueId: id,
    identifier: prevEntry?.identifier ?? id.slice(0, 8),
    attempt,
    dueAtMs: dueAt,
    error,
    timer,
  });
  publishLifecycle(id, "retry_scheduled", attempt, error ?? undefined, delay);
}

function capRecentlyExited(state: InternalState): void {
  // Bound the set so it doesn't grow forever (Symphony spec review issue 2.2).
  const MAX = 512;
  if (state.recentlyExited.size <= MAX) return;
  const iter = state.recentlyExited.values();
  while (state.recentlyExited.size > MAX) {
    const next = iter.next();
    if (next.done) break;
    state.recentlyExited.delete(next.value);
  }
}

function publishLifecycle(
  id: string,
  phase:
    | "dispatched"
    | "running"
    | "retry_scheduled"
    | "cancelled"
    | "stalled"
    | "failed",
  attempt: number,
  message?: string,
  retryInMs?: number,
): void {
  publish(id, {
    type: "lifecycle",
    phase,
    attempt,
    ...(message !== undefined ? { message } : {}),
    ...(retryInMs !== undefined ? { retryInMs } : {}),
  });
}

function buildSnapshot(state: InternalState, workflow: Workflow): DaemonSnapshot {
  return {
    generatedAt: new Date().toISOString(),
    counts: {
      running: state.running.size,
      retrying: state.retryAttempts.size,
    },
    running: Array.from(state.running.values()).map((e) => ({
      issueId: e.issueId,
      identifier: e.identifier,
      state: e.state,
      attempt: e.attempt,
      startedAt: new Date(e.startedAt).toISOString(),
      lastEventAt: e.lastEventAt ? new Date(e.lastEventAt).toISOString() : null,
      lastEvent: e.lastEventName,
      lastMessage: e.lastMessage,
      agentStep: e.agentStep,
      tokens: { ...e.tokens },
    })),
    retrying: Array.from(state.retryAttempts.values()).map((r) => ({
      issueId: r.issueId,
      identifier: r.identifier,
      attempt: r.attempt,
      dueAt: new Date(r.dueAtMs).toISOString(),
      error: r.error,
    })),
    totals: { ...state.totals },
    workflow: {
      loadedAt: new Date(workflow.loadedAt).toISOString(),
      filePath: workflow.filePath,
    },
  };
}

function investigationSnapshot(
  state: InternalState,
  id: string,
): InvestigationSnapshot | null {
  const run = state.running.get(id);
  if (run) {
    return {
      investigationId: id,
      status: "running",
      running: {
        issueId: run.issueId,
        identifier: run.identifier,
        state: run.state,
        attempt: run.attempt,
        startedAt: new Date(run.startedAt).toISOString(),
        lastEventAt: run.lastEventAt
          ? new Date(run.lastEventAt).toISOString()
          : null,
        lastEvent: run.lastEventName,
        lastMessage: run.lastMessage,
        agentStep: run.agentStep,
        tokens: { ...run.tokens },
      },
    };
  }
  const retry = state.retryAttempts.get(id);
  if (retry) {
    return {
      investigationId: id,
      status: "retrying",
      retry: {
        issueId: retry.issueId,
        identifier: retry.identifier,
        attempt: retry.attempt,
        dueAt: new Date(retry.dueAtMs).toISOString(),
        error: retry.error,
      },
    };
  }
  return null;
}

// re-export to avoid unused-import in some builds
export { loadWorkflow };
