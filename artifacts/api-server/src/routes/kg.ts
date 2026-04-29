import { Router, type IRouter } from "express";
import { getInvestigationGraph, kgAvailable, searchNodes } from "../lib/kg";
import {
  GetInvestigationGraphResponse,
  SearchKnowledgeGraphResponse,
} from "@workspace/api-zod";

const router: IRouter = Router();

router.get("/kg/search", async (req, res, next) => {
  try {
    const q = String(req.query["q"] ?? "");
    if (!q) {
      res.status(400).json({ error: "q required" });
      return;
    }
    const nodes = kgAvailable() ? await searchNodes(q) : [];
    const data = SearchKnowledgeGraphResponse.parse(
      nodes.map((n) => ({
        id: n.id,
        label: n.label,
        kind: n.kind,
        properties: n.properties ?? null,
      })),
    );
    res.json(data);
  } catch (err) {
    next(err);
  }
});

router.get("/kg/investigation/:id", async (req, res, next) => {
  try {
    const id = req.params["id"];
    if (!id) {
      res.status(400).json({ error: "id required" });
      return;
    }
    const g = kgAvailable()
      ? await getInvestigationGraph(id)
      : { nodes: [], edges: [] };
    const data = GetInvestigationGraphResponse.parse({
      nodes: g.nodes.map((n) => ({
        id: n.id,
        label: n.label,
        kind: n.kind,
        properties: n.properties ?? null,
      })),
      edges: g.edges.map((e) => ({
        id: e.id,
        from: e.from,
        to: e.to,
        kind: e.kind,
        validFrom: e.validFrom ?? null,
        validTo: e.validTo ?? null,
        properties: e.properties ?? null,
      })),
    });
    res.json(data);
  } catch (err) {
    next(err);
  }
});

export default router;
