import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import {
  agentStepsTable,
  findingsTable,
  investigationsTable,
} from "@workspace/db";
import { desc, eq } from "drizzle-orm";
import {
  CreateInvestigationBody,
  CreateInvestigationResponse,
  GetInvestigationResponse,
  ListInvestigationFindingsResponse,
  ListInvestigationsResponse,
} from "@workspace/api-zod";
import { runInvestigation } from "../lib/agents/orchestrator";
import type { StreamEvent, StreamSink } from "../lib/agents/types";

const router: IRouter = Router();

router.get("/investigations", async (_req, res, next) => {
  try {
    const rows = await db
      .select()
      .from(investigationsTable)
      .orderBy(desc(investigationsTable.createdAt))
      .limit(50);
    const data = ListInvestigationsResponse.parse(
      rows.map((r) => ({
        id: r.id,
        query: r.query,
        status: r.status as "pending" | "running" | "completed" | "failed",
        createdAt: r.createdAt.toISOString(),
        scope: r.scope,
        summary: r.summary,
      })),
    );
    res.json(data);
  } catch (err) {
    next(err);
  }
});

router.post("/investigations", async (req, res, next) => {
  try {
    const body = CreateInvestigationBody.parse(req.body);
    const [row] = await db
      .insert(investigationsTable)
      .values({
        query: body.query,
        scope: body.scope ?? null,
        status: "pending",
      })
      .returning();
    if (!row) throw new Error("insert failed");
    const data = CreateInvestigationResponse.parse({
      id: row.id,
      query: row.query,
      status: row.status,
      createdAt: row.createdAt.toISOString(),
      scope: row.scope,
      summary: row.summary,
    });
    res.json(data);
  } catch (err) {
    next(err);
  }
});

router.get("/investigations/:id", async (req, res, next) => {
  try {
    const id = req.params["id"];
    if (!id) {
      res.status(400).json({ error: "id required" });
      return;
    }
    const rows = await db
      .select()
      .from(investigationsTable)
      .where(eq(investigationsTable.id, id));
    const inv = rows[0];
    if (!inv) {
      res.status(404).json({ error: "not found" });
      return;
    }
    const steps = await db
      .select()
      .from(agentStepsTable)
      .where(eq(agentStepsTable.investigationId, id))
      .orderBy(agentStepsTable.createdAt);
    const findings = await db
      .select()
      .from(findingsTable)
      .where(eq(findingsTable.investigationId, id))
      .orderBy(findingsTable.createdAt);
    const data = GetInvestigationResponse.parse({
      id: inv.id,
      query: inv.query,
      status: inv.status as "pending" | "running" | "completed" | "failed",
      createdAt: inv.createdAt.toISOString(),
      scope: inv.scope,
      summary: inv.summary,
      steps: steps.map((s) => ({
        id: s.id,
        agentName: s.agentName,
        status: s.status,
        startedAt: s.startedAt?.toISOString() ?? null,
        finishedAt: s.finishedAt?.toISOString() ?? null,
        createdAt: s.createdAt.toISOString(),
        input: s.input,
        output: s.output,
      })),
      findings: findings.map((f) => ({
        id: f.id,
        kind: f.kind,
        title: f.title,
        summary: f.summary,
        alignmentScore: f.alignmentScore,
        confidence: f.confidence,
        evidence: f.evidence,
        rawPayload: f.rawPayload,
      })),
    });
    res.json(data);
  } catch (err) {
    next(err);
  }
});

router.get("/investigations/:id/findings", async (req, res, next) => {
  try {
    const id = req.params["id"];
    if (!id) {
      res.status(400).json({ error: "id required" });
      return;
    }
    const rows = await db
      .select()
      .from(findingsTable)
      .where(eq(findingsTable.investigationId, id))
      .orderBy(findingsTable.createdAt);
    const data = ListInvestigationFindingsResponse.parse(
      rows.map((f) => ({
        id: f.id,
        kind: f.kind,
        title: f.title,
        summary: f.summary,
        alignmentScore: f.alignmentScore,
        confidence: f.confidence,
        evidence: f.evidence,
        rawPayload: f.rawPayload,
      })),
    );
    res.json(data);
  } catch (err) {
    next(err);
  }
});

/**
 * SSE: stream the agent run for an existing investigation. The investigation
 * row must already exist (call POST /investigations first).
 */
router.get("/investigate", async (req, res) => {
  const id = String(req.query["id"] ?? "");
  if (!id) {
    res.status(400).end("id required");
    return;
  }
  const rows = await db
    .select()
    .from(investigationsTable)
    .where(eq(investigationsTable.id, id));
  const inv = rows[0];
  if (!inv) {
    res.status(404).end("not found");
    return;
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  (res as unknown as { flushHeaders?: () => void }).flushHeaders?.();

  const send: StreamSink = (e: StreamEvent) => {
    res.write(`data: ${JSON.stringify(e)}\n\n`);
  };

  const heartbeat = setInterval(() => {
    res.write(`: ping\n\n`);
  }, 15_000);

  try {
    await runInvestigation({
      investigationId: id,
      query: inv.query,
      scope: inv.scope as never,
      sink: send,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    send({ type: "agent_error", agent: "orchestrator", error: message, stepId: "" });
    await db
      .update(investigationsTable)
      .set({ status: "failed", summary: message, finishedAt: new Date() })
      .where(eq(investigationsTable.id, id));
  } finally {
    clearInterval(heartbeat);
    res.end();
  }
});

export default router;
