import { Router, type IRouter } from "express";
import { getDaemon } from "../lib/orchestrator";

const router: IRouter = Router();

/**
 * Operator observability surface (Symphony §13.7).
 *
 * - GET /api/v1/state                 — daemon snapshot
 * - GET /api/v1/investigations/:id    — per-investigation snapshot
 * - POST /api/v1/refresh              — best-effort immediate tick
 */
router.get("/v1/state", (_req, res) => {
  const daemon = getDaemon();
  if (!daemon) {
    res.status(503).json({
      error: { code: "daemon_unavailable", message: "daemon not started" },
    });
    return;
  }
  res.json(daemon.snapshot());
});

router.get("/v1/investigations/:id", (req, res) => {
  const id = req.params["id"];
  if (!id) {
    res
      .status(400)
      .json({ error: { code: "bad_request", message: "id required" } });
    return;
  }
  const daemon = getDaemon();
  if (!daemon) {
    res.status(503).json({
      error: { code: "daemon_unavailable", message: "daemon not started" },
    });
    return;
  }
  const snap = daemon.snapshotForInvestigation(id);
  if (!snap) {
    res
      .status(404)
      .json({ error: { code: "issue_not_found", message: "no live entry" } });
    return;
  }
  res.json(snap);
});

router.post("/v1/refresh", (_req, res) => {
  const daemon = getDaemon();
  if (!daemon) {
    res.status(503).json({
      error: { code: "daemon_unavailable", message: "daemon not started" },
    });
    return;
  }
  daemon.triggerTick();
  res.status(202).json({
    queued: true,
    requestedAt: new Date().toISOString(),
    operations: ["poll", "reconcile"],
  });
});

export default router;
