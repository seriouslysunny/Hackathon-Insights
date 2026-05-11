export interface WorkflowConfig {
  tracker: {
    kind: string;
    activeStates: string[];
    terminalStates: string[];
  };
  pollingIntervalMs: number;
  agent: {
    maxConcurrent: number;
    maxConcurrentByState: Record<string, number>;
    maxAttempts: number;
    maxRetryBackoffMs: number;
    stallTimeoutMs: number;
  };
  models: {
    router: string;
    spend: string;
    scorer: string;
    composer: string;
  };
  retrieval: {
    searchTermLimit: number;
    evidenceTruncateChars: number;
    scorerEvidenceTruncateChars: number;
    ministryProgramLimit: number;
    federalProgramLimit: number;
    recipientLimit: number;
    crossJurisdictionLimit: number;
    soleSourceLimit: number;
    programDriftLimit: number;
  };
}

export interface PromptSection {
  system: string;
  user: string;
}

export interface Workflow {
  config: WorkflowConfig;
  prompts: Record<string, PromptSection>;
  loadedAt: number;
  filePath: string;
}

export interface IssueCandidate {
  id: string;
  identifier: string;
  state: string;
  query: string;
  scope: unknown;
  createdAt: Date;
}

export interface RunningEntry {
  issueId: string;
  identifier: string;
  state: string;
  attempt: number;
  startedAt: number;
  lastEventAt: number;
  lastEventName: string | null;
  lastMessage: string | null;
  abort: AbortController;
  tokens: {
    input: number;
    output: number;
    total: number;
  };
  agentStep: string | null;
}

export interface RetryEntry {
  issueId: string;
  identifier: string;
  attempt: number;
  dueAtMs: number;
  error: string | null;
  timer: NodeJS.Timeout;
}

export interface OrchestratorTotals {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  secondsRunning: number;
}

export type DaemonEventKind =
  | "agent_start"
  | "agent_end"
  | "agent_error"
  | "finding"
  | "summary"
  | "done"
  | "log"
  | "usage"
  | "cancelled"
  | "retry_scheduled"
  | "stalled";
