import { readFile } from "node:fs/promises";
import { existsSync, watch as fsWatch, type FSWatcher } from "node:fs";
import path from "node:path";
import { logger } from "../logger";
import type { PromptSection, Workflow, WorkflowConfig } from "./types";

const DEFAULTS: WorkflowConfig = {
  tracker: {
    kind: "local-db",
    activeStates: ["pending", "running"],
    terminalStates: ["completed", "failed", "cancelled"],
  },
  pollingIntervalMs: 5000,
  agent: {
    maxConcurrent: 3,
    maxConcurrentByState: {},
    maxAttempts: 4,
    maxRetryBackoffMs: 60_000,
    stallTimeoutMs: 180_000,
  },
  models: {
    router: "gemini-2.5-flash",
    spend: "gemini-2.5-flash",
    scorer: "gemini-2.5-pro",
    composer: "gemini-2.5-flash",
  },
  retrieval: {
    searchTermLimit: 3,
    evidenceTruncateChars: 25_000,
    scorerEvidenceTruncateChars: 30_000,
    ministryProgramLimit: 15,
    federalProgramLimit: 6,
    recipientLimit: 8,
    crossJurisdictionLimit: 10,
    soleSourceLimit: 8,
    programDriftLimit: 8,
  },
};

export class WorkflowParseError extends Error {
  constructor(
    message: string,
    public readonly code:
      | "missing_workflow_file"
      | "workflow_parse_error"
      | "workflow_front_matter_not_a_map",
  ) {
    super(message);
    this.name = "WorkflowParseError";
  }
}

/**
 * Parse WORKFLOW.md: JSON front matter delimited by `---` lines, plus a
 * markdown body. Body sections are H2 headings (`## name`), each containing
 * `### system` and `### user` subsections.
 */
export async function loadWorkflow(filePath: string): Promise<Workflow> {
  if (!existsSync(filePath)) {
    throw new WorkflowParseError(
      `missing workflow file: ${filePath}`,
      "missing_workflow_file",
    );
  }
  const raw = await readFile(filePath, "utf8");
  const { frontMatter, body } = splitFrontMatter(raw);
  const userConfig = frontMatter ? parseFrontMatter(frontMatter) : {};
  const config = mergeConfig(DEFAULTS, userConfig);
  const prompts = parsePrompts(body);
  return {
    config,
    prompts,
    loadedAt: Date.now(),
    filePath,
  };
}

function splitFrontMatter(raw: string): { frontMatter: string | null; body: string } {
  if (!raw.startsWith("---")) {
    return { frontMatter: null, body: raw };
  }
  const rest = raw.slice(3).replace(/^\r?\n/, "");
  const closeIdx = rest.indexOf("\n---");
  if (closeIdx < 0) {
    throw new WorkflowParseError(
      "front matter is not closed with a trailing `---`",
      "workflow_parse_error",
    );
  }
  const fm = rest.slice(0, closeIdx);
  const body = rest.slice(closeIdx + 4).replace(/^\r?\n/, "");
  return { frontMatter: fm, body };
}

function parseFrontMatter(text: string): unknown {
  // Front matter is JSON (which is valid YAML). Keeps zero dependencies.
  const trimmed = text.trim();
  if (trimmed === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    throw new WorkflowParseError(
      `front matter is not valid JSON: ${(err as Error).message}`,
      "workflow_parse_error",
    );
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new WorkflowParseError(
      "front matter must be a JSON object",
      "workflow_front_matter_not_a_map",
    );
  }
  return parsed;
}

function parsePrompts(body: string): Record<string, PromptSection> {
  const prompts: Record<string, PromptSection> = {};
  const lines = body.split(/\r?\n/);

  let currentName: string | null = null;
  let currentSection: "system" | "user" | null = null;
  let buffer: string[] = [];
  let acc: PromptSection = { system: "", user: "" };

  const flush = () => {
    if (currentName && currentSection) {
      acc[currentSection] = buffer.join("\n").trim();
    }
    buffer = [];
  };
  const flushPrompt = () => {
    flush();
    if (currentName) prompts[currentName] = acc;
    acc = { system: "", user: "" };
    currentSection = null;
  };

  for (const line of lines) {
    const h2 = /^##\s+(.+?)\s*$/.exec(line);
    if (h2 && !line.startsWith("###")) {
      flushPrompt();
      const name = (h2[1] ?? "").trim().toLowerCase();
      if (name) {
        currentName = name;
      } else {
        currentName = null;
      }
      continue;
    }
    const h3 = /^###\s+(.+?)\s*$/.exec(line);
    if (h3 && currentName) {
      flush();
      const sub = (h3[1] ?? "").trim().toLowerCase();
      currentSection = sub === "system" || sub === "user" ? sub : null;
      continue;
    }
    if (currentSection) {
      buffer.push(line);
    }
  }
  flushPrompt();

  return prompts;
}

function mergeConfig(base: WorkflowConfig, userRaw: unknown): WorkflowConfig {
  const user = (userRaw ?? {}) as Record<string, unknown>;
  const tracker = (user["tracker"] ?? {}) as Record<string, unknown>;
  const polling = (user["polling"] ?? {}) as Record<string, unknown>;
  const agent = (user["agent"] ?? {}) as Record<string, unknown>;
  const models = (user["models"] ?? {}) as Record<string, unknown>;
  const retrieval = (user["retrieval"] ?? {}) as Record<string, unknown>;

  const concByState = (agent["max_concurrent_by_state"] ?? {}) as Record<
    string,
    unknown
  >;
  const normalizedConcByState: Record<string, number> = {};
  for (const [key, value] of Object.entries(concByState)) {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      normalizedConcByState[key.toLowerCase()] = Math.floor(value);
    }
  }

  return {
    tracker: {
      kind: pickString(tracker["kind"], base.tracker.kind),
      activeStates: pickStringArray(
        tracker["active_states"],
        base.tracker.activeStates,
      ),
      terminalStates: pickStringArray(
        tracker["terminal_states"],
        base.tracker.terminalStates,
      ),
    },
    pollingIntervalMs: pickPositiveInt(
      polling["interval_ms"],
      base.pollingIntervalMs,
    ),
    agent: {
      maxConcurrent: pickPositiveInt(
        agent["max_concurrent"],
        base.agent.maxConcurrent,
      ),
      maxConcurrentByState: normalizedConcByState,
      maxAttempts: pickPositiveInt(agent["max_attempts"], base.agent.maxAttempts),
      maxRetryBackoffMs: pickPositiveInt(
        agent["max_retry_backoff_ms"],
        base.agent.maxRetryBackoffMs,
      ),
      stallTimeoutMs: pickNonNegativeInt(
        agent["stall_timeout_ms"],
        base.agent.stallTimeoutMs,
      ),
    },
    models: {
      router: pickString(models["router"], base.models.router),
      spend: pickString(models["spend"], base.models.spend),
      scorer: pickString(models["scorer"], base.models.scorer),
      composer: pickString(models["composer"], base.models.composer),
    },
    retrieval: {
      searchTermLimit: pickPositiveInt(
        retrieval["search_term_limit"],
        base.retrieval.searchTermLimit,
      ),
      evidenceTruncateChars: pickPositiveInt(
        retrieval["evidence_truncate_chars"],
        base.retrieval.evidenceTruncateChars,
      ),
      scorerEvidenceTruncateChars: pickPositiveInt(
        retrieval["scorer_evidence_truncate_chars"],
        base.retrieval.scorerEvidenceTruncateChars,
      ),
      ministryProgramLimit: pickPositiveInt(
        retrieval["ministry_program_limit"],
        base.retrieval.ministryProgramLimit,
      ),
      federalProgramLimit: pickPositiveInt(
        retrieval["federal_program_limit"],
        base.retrieval.federalProgramLimit,
      ),
      recipientLimit: pickPositiveInt(
        retrieval["recipient_limit"],
        base.retrieval.recipientLimit,
      ),
      crossJurisdictionLimit: pickPositiveInt(
        retrieval["cross_jurisdiction_limit"],
        base.retrieval.crossJurisdictionLimit,
      ),
      soleSourceLimit: pickPositiveInt(
        retrieval["sole_source_limit"],
        base.retrieval.soleSourceLimit,
      ),
      programDriftLimit: pickPositiveInt(
        retrieval["program_drift_limit"],
        base.retrieval.programDriftLimit,
      ),
    },
  };
}

function pickString(value: unknown, fallback: string): string {
  return typeof value === "string" && value.length > 0 ? value : fallback;
}
function pickStringArray(value: unknown, fallback: string[]): string[] {
  if (Array.isArray(value) && value.every((v) => typeof v === "string")) {
    return value as string[];
  }
  return fallback;
}
function pickPositiveInt(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Math.floor(value);
  }
  return fallback;
}
function pickNonNegativeInt(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.floor(value);
  }
  return fallback;
}

export interface WorkflowHolder {
  get(): Workflow;
  stop(): void;
}

export async function watchWorkflow(
  filePath: string,
  onChange: (w: Workflow) => void,
): Promise<WorkflowHolder> {
  const absPath = path.resolve(filePath);
  let current = await loadWorkflow(absPath);

  let debounce: NodeJS.Timeout | null = null;
  let watcher: FSWatcher | null = null;
  try {
    watcher = fsWatch(absPath, { persistent: false }, () => {
      if (debounce) clearTimeout(debounce);
      debounce = setTimeout(async () => {
        try {
          const next = await loadWorkflow(absPath);
          current = next;
          onChange(next);
          logger.info({ filePath: absPath }, "workflow reloaded");
        } catch (err) {
          logger.error(
            { err: (err as Error).message, filePath: absPath },
            "workflow reload failed; keeping last good config",
          );
        }
      }, 150);
    });
  } catch (err) {
    logger.warn(
      { err: (err as Error).message, filePath: absPath },
      "fs.watch unavailable; workflow will not auto-reload",
    );
  }

  // Defensive periodic re-read in case fs.watch misses events on some OSes.
  // We also use this loop as the "best-effort revalidation" the spec recommends.
  const interval = setInterval(async () => {
    try {
      const next = await loadWorkflow(absPath);
      if (
        JSON.stringify(next.config) !== JSON.stringify(current.config) ||
        JSON.stringify(next.prompts) !== JSON.stringify(current.prompts)
      ) {
        current = next;
        onChange(next);
        logger.info(
          { filePath: absPath },
          "workflow reloaded (poll-detected change)",
        );
      }
    } catch {
      // ignore — handled above
    }
  }, 30_000);

  return {
    get: () => current,
    stop: () => {
      if (debounce) clearTimeout(debounce);
      if (watcher) watcher.close();
      clearInterval(interval);
    },
  };
}

