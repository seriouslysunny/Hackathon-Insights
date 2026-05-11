import { randomUUID } from "node:crypto";
import { END, START, StateGraph, Annotation } from "@langchain/langgraph";
import { db } from "@workspace/db";
import { agentStepsTable, findingsTable, investigationsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { logger } from "../logger";
import {
  alignmentScorerAgent,
  reportComposerAgent,
  retrieverAgent,
  routerAgent,
  spendAnalystAgent,
  type AgentContext,
  type SpendInsight,
} from "./agents";
import { kgAvailable, upsertEdge, upsertNode } from "../kg";
import type { Workflow } from "../orchestrator/types";
import type { UsageTotals } from "../llm";
import type {
  AgentFinding,
  AgentState,
  StreamSink,
} from "./types";

const StateAnno = Annotation.Root({
  investigationId: Annotation<string>(),
  query: Annotation<string>(),
  scope: Annotation<AgentState["scope"]>(),
  plan: Annotation<AgentState["plan"] | undefined>(),
  evidenceBundle: Annotation<AgentState["evidenceBundle"]>({
    reducer: (_a, b) => b,
    default: () => ({
      federalPrograms: [],
      recipients: [],
      crossJurisdiction: [],
      weakSoleSource: [],
      programDrift: [],
      raw: [],
    }),
  }),
  insights: Annotation<SpendInsight[]>({
    reducer: (_a, b) => b,
    default: () => [],
  }),
  findings: Annotation<AgentFinding[]>({
    reducer: (_a, b) => b,
    default: () => [],
  }),
  summary: Annotation<string | undefined>(),
});

async function recordStep<T>(
  investigationId: string,
  agentName: string,
  input: unknown,
  sink: StreamSink,
  signal: AbortSignal | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  if (signal?.aborted) throw new Error("aborted");
  const stepId = randomUUID();
  const startedAt = new Date();
  const [row] = await db
    .insert(agentStepsTable)
    .values({
      id: stepId,
      investigationId,
      agentName,
      status: "running",
      input: input as object,
      startedAt,
    })
    .returning({ id: agentStepsTable.id });
  sink({ type: "agent_start", agent: agentName, input, stepId: row?.id ?? stepId });
  try {
    const out = await fn();
    await db
      .update(agentStepsTable)
      .set({
        status: "completed",
        finishedAt: new Date(),
        output: out as object,
      })
      .where(eq(agentStepsTable.id, stepId));
    sink({ type: "agent_end", agent: agentName, output: out, stepId });
    return out;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await db
      .update(agentStepsTable)
      .set({
        status: "failed",
        finishedAt: new Date(),
        output: { error: message } as object,
      })
      .where(eq(agentStepsTable.id, stepId));
    sink({ type: "agent_error", agent: agentName, error: message, stepId });
    throw err;
  }
}

export interface RunInvestigationArgs {
  investigationId: string;
  query: string;
  scope?: AgentState["scope"];
  sink: StreamSink;
  workflow: Workflow;
  attempt: number;
  signal?: AbortSignal;
  onUsage?: (usage: UsageTotals) => void;
}

export async function runInvestigation(
  args: RunInvestigationArgs,
): Promise<{ summary: string; findings: AgentFinding[] }> {
  const { investigationId, query, scope, sink, workflow, attempt, signal, onUsage } = args;

  const ctx: AgentContext = {
    workflow,
    attempt,
    ...(signal !== undefined ? { signal } : {}),
    ...(onUsage !== undefined ? { onUsage } : {}),
  };

  const builder = new StateGraph(StateAnno)
    .addNode("router", async (s) => {
      const plan = await recordStep(
        investigationId,
        "Router",
        { query: s.query, attempt },
        sink,
        signal,
        () => routerAgent(s as unknown as AgentState, ctx),
      );
      return { plan };
    })
    .addNode("retriever", async (s) => {
      const evidenceBundle = await recordStep(
        investigationId,
        "Retriever",
        { plan: s.plan },
        sink,
        signal,
        () => retrieverAgent(s as unknown as AgentState, ctx),
      );
      return { evidenceBundle };
    })
    .addNode("spend", async (s) => {
      const insights = await recordStep(
        investigationId,
        "Spend Analyst",
        { plan: s.plan },
        sink,
        signal,
        () => spendAnalystAgent(s as unknown as AgentState, ctx),
      );
      return { insights };
    })
    .addNode("scorer", async (s) => {
      const findings = await recordStep(
        investigationId,
        "Alignment Scorer",
        { insightCount: s.insights.length },
        sink,
        signal,
        () => alignmentScorerAgent(s as unknown as AgentState, s.insights, ctx),
      );
      for (const f of findings) {
        await db.insert(findingsTable).values({
          id: f.id,
          investigationId,
          kind: f.kind,
          title: f.title,
          summary: f.summary,
          alignmentScore: f.alignmentScore,
          confidence: f.confidence,
          evidence: f.evidence,
          rawPayload: f.rawPayload,
        });
        sink({ type: "finding", finding: f });
      }
      return { findings };
    })
    .addNode("composer", async (s) => {
      const summary = await recordStep(
        investigationId,
        "Report Composer",
        { findingCount: s.findings.length },
        sink,
        signal,
        () => reportComposerAgent(s as unknown as AgentState, ctx),
      );
      sink({ type: "summary", summary });
      return { summary };
    })
    .addEdge(START, "router")
    .addEdge("router", "retriever")
    .addEdge("retriever", "spend")
    .addEdge("spend", "scorer")
    .addEdge("scorer", "composer")
    .addEdge("composer", END);

  const graph = builder.compile();

  const result = await graph.invoke({
    investigationId,
    query,
    scope: scope ?? null,
  });

  const finalFindings = result.findings ?? [];
  const summary = result.summary ?? "(no summary)";

  await db
    .update(investigationsTable)
    .set({ status: "completed", summary, finishedAt: new Date() })
    .where(eq(investigationsTable.id, investigationId));

  // Best-effort KG write
  if (kgAvailable()) {
    try {
      await upsertNode({
        id: `investigation:${investigationId}`,
        label: query,
        kind: "Investigation",
      });
      for (const f of finalFindings) {
        await upsertNode({
          id: `finding:${f.id}`,
          label: f.title,
          kind: "Finding",
          properties: {
            kind: f.kind,
            alignmentScore: f.alignmentScore,
            confidence: f.confidence,
          },
        });
        await upsertEdge({
          id: `inv-finding:${f.id}`,
          from: `investigation:${investigationId}`,
          to: `finding:${f.id}`,
          kind: "PRODUCED",
        });
        for (const ev of f.evidence) {
          const evId = `evidence:${hash(ev.label)}`;
          await upsertNode({
            id: evId,
            label: ev.label,
            kind: "Evidence",
            properties: { source: ev.source },
          });
          await upsertEdge({
            id: `f-ev:${f.id}:${hash(ev.label)}`,
            from: `finding:${f.id}`,
            to: evId,
            kind: "EVIDENCE_FOR",
          });
        }
      }
    } catch (err) {
      logger.warn({ err }, "KG write failed (non-fatal)");
    }
  }

  sink({ type: "done", investigationId });
  return { summary, findings: finalFindings };
}

function hash(s: string): string {
  let h = 0;
  for (let i = 0; i < s.length; i++) {
    h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
  }
  return Math.abs(h).toString(36);
}
