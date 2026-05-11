import { randomUUID } from "node:crypto";
import {
  alignment as alignmentQ,
  federal as federalQ,
  ministries as ministriesQ,
  recipients as recipientsQ,
} from "@workspace/hackathon-db";
import { completeJson, type UsageTotals } from "../llm";
import { render } from "../orchestrator/template";
import type { Workflow } from "../orchestrator/types";
import type {
  AgentFinding,
  AgentState,
  EvidenceItem,
  ResearchPlan,
} from "./types";

export interface AgentContext {
  workflow: Workflow;
  attempt: number;
  signal?: AbortSignal;
  onUsage?: (usage: UsageTotals) => void;
}

function requirePrompt(workflow: Workflow, name: string) {
  const p = workflow.prompts[name];
  if (!p || (!p.system && !p.user)) {
    throw new Error(`workflow prompt "${name}" missing in WORKFLOW.md`);
  }
  return p;
}

function abortIf(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error("aborted");
}

/* ---------- Router ---------- */
export async function routerAgent(
  state: AgentState,
  ctx: AgentContext,
): Promise<ResearchPlan> {
  abortIf(ctx.signal);
  const ministries = await ministriesQ.listAuthoritative();
  const ministryList = ministries.map((m) => m.name).join(", ");
  const prompt = requirePrompt(ctx.workflow, "router");
  const vars = {
    issue: {
      query: state.query,
      scope: JSON.stringify(state.scope ?? {}),
      attempt: ctx.attempt,
    },
    ministry_list: ministryList,
  };
  return completeJson<ResearchPlan>({
    model: ctx.workflow.config.models.router,
    system: render(prompt.system, vars),
    user: render(prompt.user, vars),
    signal: ctx.signal,
    onUsage: ctx.onUsage,
  });
}

/* ---------- Retriever ---------- */
export async function retrieverAgent(
  state: AgentState,
  ctx: AgentContext,
): Promise<AgentState["evidenceBundle"]> {
  abortIf(ctx.signal);
  const plan = state.plan;
  if (!plan) throw new Error("retrieverAgent: missing plan");
  const r = ctx.workflow.config.retrieval;

  const bundle: AgentState["evidenceBundle"] = {
    federalPrograms: [],
    recipients: [],
    crossJurisdiction: [],
    weakSoleSource: [],
    programDrift: [],
    raw: [],
  };

  if (plan.ministry) {
    abortIf(ctx.signal);
    const min = await ministriesQ.getByName(plan.ministry);
    if (min) {
      const fs = await ministriesQ.fiscalSummary(min.name).catch(() => []);
      const programs = await ministriesQ
        .topPrograms(min.name, plan.fiscalYear ?? undefined, r.ministryProgramLimit)
        .catch(() => []);
      bundle.ministry = {
        name: min.name,
        description: min.description,
        minister: min.minister,
        fiscalSummary: fs,
        programs,
      };
      bundle.raw.push({
        source: "general.ministries",
        label: `Ministry mandate: ${min.name}`,
        snippet: min.description ?? "",
      });
      programs.slice(0, 6).forEach((p) =>
        bundle.raw.push({
          source: "ab.ab_grants_programs",
          label: `${p.program} (${p.display_fiscal_year})`,
          amount: p.total_amount,
          snippet: `${p.count} grants under ${p.ministry}`,
        }),
      );
    }
  }

  for (const term of plan.searchTerms.slice(0, r.searchTermLimit)) {
    abortIf(ctx.signal);
    const fp = await federalQ
      .searchPrograms(term, r.federalProgramLimit)
      .catch(() => []);
    bundle.federalPrograms.push(...fp);
    fp.slice(0, 3).forEach((p) =>
      bundle.raw.push({
        source: "fed.grants_contributions",
        label: `Federal program: ${p.prog_name_en}`,
        amount: p.total_value,
        snippet: p.example_purpose ?? p.example_expected_results ?? "",
      }),
    );
  }

  if (plan.recipientName || plan.intent === "cross_jurisdiction") {
    abortIf(ctx.signal);
    const recips = await recipientsQ
      .search(plan.recipientName ?? plan.searchTerms[0] ?? "", r.recipientLimit)
      .catch(() => []);
    bundle.recipients.push(...recips);
    recips.slice(0, 4).forEach((rec) =>
      bundle.raw.push({
        source: "general.entity_golden_records",
        label: `Recipient: ${rec.canonical_name}`,
        snippet: `Sources: ${rec.dataset_sources.join(", ")}`,
      }),
    );
  }

  if (plan.intent === "cross_jurisdiction" || plan.intent === "broad") {
    abortIf(ctx.signal);
    const xj = await alignmentQ
      .crossJurisdictionRecipients(
        plan.searchTerms[0] ?? "",
        r.crossJurisdictionLimit,
      )
      .catch(() => []);
    bundle.crossJurisdiction.push(...xj);
    xj.slice(0, 4).forEach((c) =>
      bundle.raw.push({
        source: "general.entity_golden_records",
        label: `Dual-funded: ${c.canonical_name}`,
        snippet: `AB: $${c.ab_total ?? "?"} (${c.ab_grant_count ?? 0}) | FED: $${c.fed_total ?? "?"} (${c.fed_grant_count ?? 0})`,
      }),
    );
  }

  if (plan.intent === "sole_source" || plan.intent === "broad") {
    abortIf(ctx.signal);
    const ws = await alignmentQ
      .weakSoleSourceJustifications(r.soleSourceLimit)
      .catch(() => []);
    bundle.weakSoleSource.push(...ws);
    ws.slice(0, 4).forEach((s) =>
      bundle.raw.push({
        source: "ab.ab_sole_source",
        label: `Sole-source: ${s.vendor ?? "?"} (${s.ministry ?? "?"})`,
        amount: s.amount,
        snippet: `Justification: ${(s.permitted_situations ?? "").slice(0, 200)}`,
      }),
    );
  }

  if (plan.intent === "broad" || plan.intent === "ministry_focus") {
    abortIf(ctx.signal);
    const drift = await alignmentQ
      .federalProgramDrift(r.programDriftLimit)
      .catch(() => []);
    bundle.programDrift.push(...drift);
  }

  return bundle;
}

/* ---------- Spend Analyst ---------- */
export interface SpendInsight {
  headline: string;
  observation: string;
  numbers: Record<string, string>;
}

export async function spendAnalystAgent(
  state: AgentState,
  ctx: AgentContext,
): Promise<SpendInsight[]> {
  abortIf(ctx.signal);
  const prompt = requirePrompt(ctx.workflow, "spend");
  const vars = {
    issue: {
      query: state.query,
      scope: JSON.stringify(state.scope ?? {}),
      attempt: ctx.attempt,
    },
    plan: JSON.stringify(state.plan),
    evidence: JSON.stringify(
      truncate(state.evidenceBundle, ctx.workflow.config.retrieval.evidenceTruncateChars),
    ),
  };
  const out = await completeJson<{ insights: SpendInsight[] }>({
    model: ctx.workflow.config.models.spend,
    system: render(prompt.system, vars),
    user: render(prompt.user, vars),
    signal: ctx.signal,
    onUsage: ctx.onUsage,
  });
  return out.insights ?? [];
}

/* ---------- Alignment Scorer ---------- */
export interface AlignmentRaw {
  findings: Array<{
    kind: AgentFinding["kind"];
    title: string;
    summary: string;
    alignmentScore: number;
    confidence: number;
    evidenceLabels: string[];
  }>;
}

export async function alignmentScorerAgent(
  state: AgentState,
  insights: SpendInsight[],
  ctx: AgentContext,
): Promise<AgentFinding[]> {
  abortIf(ctx.signal);
  const prompt = requirePrompt(ctx.workflow, "scorer");
  const vars = {
    issue: {
      query: state.query,
      scope: JSON.stringify(state.scope ?? {}),
      attempt: ctx.attempt,
    },
    plan: JSON.stringify(state.plan),
    insights: JSON.stringify(insights),
    evidence: JSON.stringify(
      truncate(
        state.evidenceBundle,
        ctx.workflow.config.retrieval.scorerEvidenceTruncateChars,
      ),
    ),
  };
  const raw = await completeJson<AlignmentRaw>({
    model: ctx.workflow.config.models.scorer,
    system: render(prompt.system, vars),
    user: render(prompt.user, vars),
    signal: ctx.signal,
    onUsage: ctx.onUsage,
  });

  const labelToEvidence = new Map<string, EvidenceItem>();
  for (const item of state.evidenceBundle.raw) {
    labelToEvidence.set(item.label, item);
  }

  return (raw.findings ?? []).map((f) => ({
    id: randomUUID(),
    kind: f.kind,
    title: f.title,
    summary: f.summary,
    alignmentScore: clamp(f.alignmentScore, -1, 1),
    confidence: clamp(f.confidence, 0, 1),
    evidence: f.evidenceLabels
      .map((label) => labelToEvidence.get(label))
      .filter((e): e is EvidenceItem => Boolean(e)),
    rawPayload: {
      generatedBy: "alignmentScorerAgent",
      model: ctx.workflow.config.models.scorer,
      raw: f,
    },
  }));
}

/* ---------- Report Composer ---------- */
export async function reportComposerAgent(
  state: AgentState,
  ctx: AgentContext,
): Promise<string> {
  abortIf(ctx.signal);
  const prompt = requirePrompt(ctx.workflow, "composer");
  const findingsMeta = state.findings.map((f) => ({
    kind: f.kind,
    title: f.title,
    summary: f.summary,
    alignmentScore: f.alignmentScore,
  }));
  const vars = {
    issue: {
      query: state.query,
      scope: JSON.stringify(state.scope ?? {}),
      attempt: ctx.attempt,
    },
    findings_meta: JSON.stringify(findingsMeta),
  };
  const out = await completeJson<{ summary: string }>({
    model: ctx.workflow.config.models.composer,
    system: render(prompt.system, vars),
    user: render(prompt.user, vars),
    signal: ctx.signal,
    onUsage: ctx.onUsage,
  });
  return out.summary;
}

/* ---------- Helpers ---------- */
function truncate(obj: unknown, maxChars: number): unknown {
  const s = JSON.stringify(obj);
  if (s.length <= maxChars) return obj;
  return JSON.parse(s.slice(0, maxChars - 1) + "}");
}
function clamp(n: number, lo: number, hi: number): number {
  if (Number.isNaN(n)) return 0;
  return Math.max(lo, Math.min(hi, n));
}
