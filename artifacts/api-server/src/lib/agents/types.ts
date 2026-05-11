export interface AgentState {
  investigationId: string;
  query: string;
  scope?: {
    jurisdiction?: "federal" | "alberta" | "both";
    ministry?: string | null;
    program?: string | null;
    fiscalYear?: string | null;
  } | null;

  plan?: ResearchPlan;
  evidenceBundle: EvidenceBundle;
  findings: AgentFinding[];
  summary?: string;
}

export interface ResearchPlan {
  intent: "ministry_focus" | "recipient_focus" | "cross_jurisdiction" | "sole_source" | "broad";
  searchTerms: string[];
  ministry?: string | null;
  program?: string | null;
  recipientName?: string | null;
  fiscalYear?: string | null;
  rationale: string;
}

export interface EvidenceItem {
  source: string;
  label: string;
  snippet?: string | null;
  url?: string | null;
  amount?: string | null;
  meta?: Record<string, unknown> | null;
}

export interface EvidenceBundle {
  ministry?: {
    name: string;
    description?: string | null;
    minister?: string | null;
    fiscalSummary?: unknown;
    programs?: unknown[];
  } | null;
  federalPrograms: unknown[];
  recipients: unknown[];
  crossJurisdiction: unknown[];
  weakSoleSource: unknown[];
  programDrift: unknown[];
  raw: EvidenceItem[];
}

export interface AgentFinding {
  id: string;
  kind:
    | "cross_jurisdiction_duplication"
    | "ministry_mandate_mismatch"
    | "weak_sole_source_justification"
    | "federal_program_drift"
    | "recipient_mission_mismatch"
    | "general";
  title: string;
  summary: string;
  alignmentScore: number;
  confidence: number;
  evidence: EvidenceItem[];
  rawPayload: Record<string, unknown>;
}

export type StreamEvent =
  | { type: "agent_start"; agent: string; input?: unknown; stepId: string }
  | { type: "agent_end"; agent: string; output?: unknown; stepId: string }
  | { type: "agent_error"; agent: string; error: string; stepId: string }
  | { type: "finding"; finding: AgentFinding }
  | { type: "summary"; summary: string }
  | { type: "done"; investigationId: string }
  | { type: "log"; message: string }
  | {
      type: "usage";
      input: number;
      output: number;
      total: number;
      agent?: string;
    }
  | {
      type: "lifecycle";
      phase:
        | "dispatched"
        | "running"
        | "retry_scheduled"
        | "cancelled"
        | "stalled"
        | "failed";
      attempt: number;
      message?: string;
      retryInMs?: number;
    };

export type StreamSink = (e: StreamEvent) => void;
