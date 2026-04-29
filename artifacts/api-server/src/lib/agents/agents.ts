import { randomUUID } from "node:crypto";
import {
  alignment as alignmentQ,
  federal as federalQ,
  ministries as ministriesQ,
  recipients as recipientsQ,
} from "@workspace/hackathon-db";
import { completeJson, FAST_MODEL, PRO_MODEL } from "../llm";
import type {
  AgentFinding,
  AgentState,
  EvidenceItem,
  ResearchPlan,
} from "./types";

/* ---------- Router ---------- */
export async function routerAgent(state: AgentState): Promise<ResearchPlan> {
  const ministries = await ministriesQ.listAuthoritative();
  const ministryList = ministries.map((m) => m.name).join(", ");
  const plan = await completeJson<ResearchPlan>({
    model: FAST_MODEL,
    system: `You are a routing planner for a Canadian government policy
misalignment investigator. Given a user's query, decide which investigation lane
to pursue and produce 3-6 short search terms suitable for full-text search over
Alberta + federal grants. Output strict JSON.

Lanes:
- ministry_focus: a specific Alberta ministry's spending vs mandate
- recipient_focus: a specific recipient organisation
- cross_jurisdiction: same recipient funded by both fed + AB
- sole_source: weak-justification non-competitive procurement
- broad: open-ended

Ministries available: ${ministryList}

Return JSON with shape:
{ "intent": <lane>, "searchTerms": string[], "ministry": string|null,
  "program": string|null, "recipientName": string|null,
  "fiscalYear": string|null, "rationale": string }`,
    user: `Query: "${state.query}"\nUser scope hint: ${JSON.stringify(state.scope ?? {})}`,
  });
  return plan;
}

/* ---------- Retriever ---------- */
export async function retrieverAgent(
  state: AgentState,
): Promise<AgentState["evidenceBundle"]> {
  const plan = state.plan;
  if (!plan) throw new Error("retrieverAgent: missing plan");

  const bundle: AgentState["evidenceBundle"] = {
    federalPrograms: [],
    recipients: [],
    crossJurisdiction: [],
    weakSoleSource: [],
    programDrift: [],
    raw: [],
  };

  if (plan.ministry) {
    const min = await ministriesQ.getByName(plan.ministry);
    if (min) {
      const fs = await ministriesQ.fiscalSummary(min.name).catch(() => []);
      const programs = await ministriesQ
        .topPrograms(min.name, plan.fiscalYear ?? undefined, 15)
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

  for (const term of plan.searchTerms.slice(0, 3)) {
    const fp = await federalQ.searchPrograms(term, 6).catch(() => []);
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
    const recips = await recipientsQ
      .search(plan.recipientName ?? plan.searchTerms[0] ?? "", 8)
      .catch(() => []);
    bundle.recipients.push(...recips);
    recips.slice(0, 4).forEach((r) =>
      bundle.raw.push({
        source: "general.entity_golden_records",
        label: `Recipient: ${r.canonical_name}`,
        snippet: `Sources: ${r.dataset_sources.join(", ")}`,
      }),
    );
  }

  if (plan.intent === "cross_jurisdiction" || plan.intent === "broad") {
    const xj = await alignmentQ
      .crossJurisdictionRecipients(plan.searchTerms[0] ?? "", 10)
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
    const ws = await alignmentQ.weakSoleSourceJustifications(8).catch(() => []);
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
    const drift = await alignmentQ.federalProgramDrift(8).catch(() => []);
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
): Promise<SpendInsight[]> {
  const out = await completeJson<{ insights: SpendInsight[] }>({
    model: FAST_MODEL,
    system: `You are a fiscal analyst. Given evidence about Canadian / Albertan
government spending, produce 2-4 concrete numerical observations (largest
recipients, year-over-year changes, sole-source proportion, dual-funding
overlaps). Output JSON: { "insights": SpendInsight[] }`,
    user: `Query: ${state.query}\nPlan: ${JSON.stringify(state.plan)}\nEvidence: ${JSON.stringify(
      truncate(state.evidenceBundle, 25_000),
    )}`,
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
): Promise<AgentFinding[]> {
  const raw = await completeJson<AlignmentRaw>({
    model: PRO_MODEL,
    system: `You are an investigative policy analyst comparing STATED policy
outcomes (mandates, program purposes, expected results) against ACTUAL spending
behaviour. Produce 2-5 findings.

For each finding, choose kind from:
- cross_jurisdiction_duplication
- ministry_mandate_mismatch
- weak_sole_source_justification
- federal_program_drift
- recipient_mission_mismatch
- general

alignmentScore is from -1 (severe misalignment) to +1 (strong alignment).
confidence is 0..1. Evidence labels MUST come from the evidence bundle's "raw"
items (use their "label" field). Output strict JSON.`,
    user: `Query: ${state.query}
Plan: ${JSON.stringify(state.plan)}
Spend insights: ${JSON.stringify(insights)}
Evidence: ${JSON.stringify(truncate(state.evidenceBundle, 30_000))}`,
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
      model: PRO_MODEL,
      raw: f,
    },
  }));
}

/* ---------- Report Composer ---------- */
export async function reportComposerAgent(state: AgentState): Promise<string> {
  const out = await completeJson<{ summary: string }>({
    model: FAST_MODEL,
    system: `You are an editor. Write a 4-6 sentence executive summary of the
investigation: what we asked, what we looked at, what we found, and what to do
next. Plain text only inside the JSON string. Output: { "summary": string }`,
    user: `Query: ${state.query}\nFindings: ${JSON.stringify(
      state.findings.map((f) => ({
        kind: f.kind,
        title: f.title,
        summary: f.summary,
        alignmentScore: f.alignmentScore,
      })),
    )}`,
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
