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
import type { StreamEvent } from "../lib/agents/types";
import { getDaemon, subscribe } from "../lib/orchestrator";

const router: IRouter = Router();

type WireStatus = "pending" | "running" | "completed" | "failed";

/**
 * The DB carries an additional "cancelled" status that the public API zod
 * schemas don't know about. Map it to "failed" at the wire boundary so the
 * generated client keeps working until the OpenAPI spec is updated.
 */
function mapStatus(raw: string): WireStatus {
  if (raw === "cancelled") return "failed";
  if (raw === "pending" || raw === "running" || raw === "completed" || raw === "failed") {
    return raw;
  }
  return "failed";
}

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
        status: mapStatus(r.status),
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
    // Nudge the daemon so the row is picked up immediately rather than
    // on the next scheduled tick.
    getDaemon()?.triggerTick();
    const data = CreateInvestigationResponse.parse({
      id: row.id,
      query: row.query,
      status: mapStatus(row.status),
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
      status: mapStatus(inv.status),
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

router.post("/investigations/:id/cancel", async (req, res, next) => {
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
    await db
      .update(investigationsTable)
      .set({ status: "cancelled", finishedAt: new Date() })
      .where(eq(investigationsTable.id, id));
    // Best-effort: ask the daemon to abort an in-flight worker.
    const daemon = getDaemon();
    const aborted = daemon ? daemon.requestCancel(id) : false;
    res.json({ id, cancelled: true, abortedInFlight: aborted });
  } catch (err) {
    next(err);
  }
});

/**
 * SSE: subscribe to the daemon's event stream for this investigation. The
 * daemon is the sole driver of execution; this route only observes.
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

  const write = (e: StreamEvent) => {
    res.write(`data: ${JSON.stringify(e)}\n\n`);
  };

  // If the investigation already reached a terminal state, send a final
  // summary event and close — no need to keep the connection open.
  if (
    inv.status === "completed" ||
    inv.status === "failed" ||
    inv.status === "cancelled"
  ) {
    write({
      type: "log",
      message: `investigation already ${inv.status}`,
    });
    if (inv.summary) write({ type: "summary", summary: inv.summary });
    write({ type: "done", investigationId: id });
    res.end();
    return;
  }

  const heartbeat = setInterval(() => {
    res.write(`: ping\n\n`);
  }, 15_000);

  // Nudge the daemon so a freshly-created investigation picks up quickly.
  getDaemon()?.triggerTick();

  let unsubscribe: (() => void) | null = null;
  const cleanup = () => {
    clearInterval(heartbeat);
    if (unsubscribe) {
      unsubscribe();
      unsubscribe = null;
    }
  };
  unsubscribe = subscribe(id, (e) => {
    write(e);
    if (e.type === "done") {
      cleanup();
      res.end();
    }
  });
  req.on("close", cleanup);
});

export default router;
