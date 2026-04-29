import { Router, type IRouter } from "express";
import { randomUUID } from "node:crypto";
import { db, ingestedDocsTable } from "@workspace/db";
import { IngestTextBody, IngestTextResponse } from "@workspace/api-zod";
import { completeJson, FAST_MODEL } from "../lib/llm";
import { kgAvailable, upsertEdge, upsertNode } from "../lib/kg";

const router: IRouter = Router();

interface ExtractedGraph {
  entities: { id: string; label: string; kind: string }[];
  relations: { from: string; to: string; kind: string }[];
}

router.post("/ingest/text", async (req, res, next) => {
  try {
    const body = IngestTextBody.parse(req.body);
    const docId = randomUUID();

    const extracted = await completeJson<ExtractedGraph>({
      model: FAST_MODEL,
      system: `Extract entities and relations from a Canadian/Albertan policy
or news document. Entity kinds: Policy, Portfolio, Program, Contract,
Recipient, Outcome, Budget, Person, Organization. Relation kinds: BELONGS_TO,
FUNDS, DELIVERS, ALIGNS_WITH, MENTIONS. Output strict JSON.

Schema: { "entities": [{ "id": string, "label": string, "kind": string }],
          "relations": [{ "from": string, "to": string, "kind": string }] }`,
      user: `Title: ${body.title}\nKind: ${body.kind}\nBody:\n${body.body.slice(0, 12000)}`,
    }).catch(() => ({ entities: [], relations: [] }));

    const docNodeId = `doc:${docId}`;
    const kgNodes: Array<{ id: string; label: string; kind: string }> = [];

    if (kgAvailable()) {
      try {
        await upsertNode({
          id: docNodeId,
          label: body.title,
          kind: "Document",
          properties: { kind: body.kind, sourceUrl: body.sourceUrl },
        });
        for (const e of extracted.entities) {
          const id = `${e.kind.toLowerCase()}:${e.id}`;
          await upsertNode({ id, label: e.label, kind: e.kind });
          await upsertEdge({
            id: `doc-mentions:${docId}:${id}`,
            from: docNodeId,
            to: id,
            kind: "MENTIONED_IN",
          });
          kgNodes.push({ id, label: e.label, kind: e.kind });
        }
        for (const r of extracted.relations) {
          const fromId = `${r.from}`;
          const toId = `${r.to}`;
          await upsertEdge({
            id: `doc-rel:${docId}:${fromId}:${toId}:${r.kind}`,
            from: fromId,
            to: toId,
            kind: r.kind,
          });
        }
      } catch {
        // best-effort
      }
    }

    await db.insert(ingestedDocsTable).values({
      id: docId,
      title: body.title,
      kind: body.kind,
      sourceUrl: body.sourceUrl ?? null,
      body: body.body,
      entityCount: extracted.entities.length,
      edgeCount: extracted.relations.length,
    });

    const data = IngestTextResponse.parse({
      id: docId,
      entitiesExtracted: extracted.entities.length,
      edgesExtracted: extracted.relations.length,
      kgNodes: kgNodes.map((n) => ({
        id: n.id,
        label: n.label,
        kind: n.kind,
        properties: null,
      })),
    });
    res.json(data);
  } catch (err) {
    next(err);
  }
});

export default router;
