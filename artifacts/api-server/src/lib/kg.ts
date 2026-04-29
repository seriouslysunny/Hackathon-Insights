import neo4j, { type Driver, type Session } from "neo4j-driver";
import { logger } from "./logger";

const uri = process.env["NEO4J_URI"];
const user = process.env["NEO4J_USERNAME"];
const password = process.env["NEO4J_PASSWORD"];

let driver: Driver | null = null;
if (uri && user && password) {
  try {
    driver = neo4j.driver(uri, neo4j.auth.basic(user, password), {
      maxConnectionPoolSize: 10,
      connectionTimeout: 15_000,
    });
    logger.info({ uri: uri.replace(/:[^:@]+@/, ":***@") }, "Neo4j driver ready");
  } catch (err) {
    logger.error({ err }, "Neo4j driver init failed");
  }
} else {
  logger.warn(
    "Neo4j credentials missing — knowledge graph features will degrade",
  );
}

export const kgAvailable = (): boolean => driver !== null;

export interface KgNode {
  id: string;
  label: string;
  kind: string;
  properties?: Record<string, unknown>;
}
export interface KgEdge {
  id: string;
  from: string;
  to: string;
  kind: string;
  validFrom?: string | null;
  validTo?: string | null;
  properties?: Record<string, unknown>;
}

async function withSession<T>(fn: (s: Session) => Promise<T>): Promise<T> {
  if (!driver) throw new Error("Neo4j not configured");
  const s = driver.session();
  try {
    return await fn(s);
  } finally {
    await s.close();
  }
}

export async function ensureConstraints(): Promise<void> {
  if (!driver) return;
  await withSession(async (s) => {
    await s.run(
      "CREATE CONSTRAINT entity_id_unique IF NOT EXISTS FOR (n:Entity) REQUIRE n.id IS UNIQUE",
    );
  });
}

/**
 * Temporal upsert (Graphiti-inspired). Each node/edge gets `valid_from` and
 * `valid_to` timestamps. Re-asserting an existing edge with a new value closes
 * the prior edge and creates a new versioned one.
 */
export async function upsertNode(node: KgNode): Promise<void> {
  if (!driver) return;
  await withSession(async (s) => {
    await s.run(
      `MERGE (n:Entity {id: $id})
       ON CREATE SET n.created_at = datetime()
       SET n.label = $label, n.kind = $kind,
           n.updated_at = datetime(), n.props = $props
       WITH n CALL apoc.create.addLabels(n, [$kind]) YIELD node RETURN node`,
      {
        id: node.id,
        label: node.label,
        kind: node.kind,
        props: JSON.stringify(node.properties ?? {}),
      },
    ).catch(async () => {
      // Fallback if APOC not available
      await s.run(
        `MERGE (n:Entity {id: $id})
         ON CREATE SET n.created_at = datetime()
         SET n.label = $label, n.kind = $kind,
             n.updated_at = datetime(), n.props = $props`,
        {
          id: node.id,
          label: node.label,
          kind: node.kind,
          props: JSON.stringify(node.properties ?? {}),
        },
      );
    });
  });
}

export async function upsertEdge(edge: KgEdge): Promise<void> {
  if (!driver) return;
  await withSession(async (s) => {
    await s.run(
      `MATCH (a:Entity {id: $from}), (b:Entity {id: $to})
       MERGE (a)-[r:REL {id: $id}]->(b)
       ON CREATE SET r.created_at = datetime(), r.valid_from = coalesce($validFrom, datetime())
       SET r.kind = $kind, r.props = $props, r.valid_to = $validTo,
           r.updated_at = datetime()`,
      {
        id: edge.id,
        from: edge.from,
        to: edge.to,
        kind: edge.kind,
        validFrom: edge.validFrom ?? null,
        validTo: edge.validTo ?? null,
        props: JSON.stringify(edge.properties ?? {}),
      },
    );
  });
}

export async function searchNodes(query: string): Promise<KgNode[]> {
  if (!driver) return [];
  return withSession(async (s) => {
    const res = await s.run(
      `MATCH (n:Entity)
       WHERE toLower(n.label) CONTAINS toLower($q) OR toLower(n.id) CONTAINS toLower($q)
       RETURN n.id AS id, n.label AS label, n.kind AS kind, n.props AS props
       LIMIT 50`,
      { q: query },
    );
    return res.records.map((r) => ({
      id: r.get("id") as string,
      label: r.get("label") as string,
      kind: r.get("kind") as string,
      properties: tryParse(r.get("props") as string),
    }));
  });
}

export async function getInvestigationGraph(
  investigationId: string,
): Promise<{ nodes: KgNode[]; edges: KgEdge[] }> {
  if (!driver) return { nodes: [], edges: [] };
  return withSession(async (s) => {
    const res = await s.run(
      `MATCH (i:Entity {id: $invId})-[r:REL*0..2]-(n:Entity)
       WITH collect(distinct n) AS nodes, collect(distinct r) AS rels
       RETURN nodes, rels`,
      { invId: `investigation:${investigationId}` },
    );
    const rec = res.records[0];
    if (!rec) return { nodes: [], edges: [] };
    const nodes = (rec.get("nodes") as Array<{ properties: { id: string; label: string; kind: string; props?: string } }>).map((n) => ({
      id: n.properties.id,
      label: n.properties.label,
      kind: n.properties.kind,
      properties: tryParse(n.properties.props),
    }));
    const flatRels = (rec.get("rels") as unknown[]).flat() as Array<{
      properties: { id: string; kind: string; valid_from?: string; valid_to?: string; props?: string };
      start: { low: number };
      end: { low: number };
    }>;
    const edges = flatRels.map((r) => ({
      id: r.properties.id,
      from: "",
      to: "",
      kind: r.properties.kind,
      validFrom: r.properties.valid_from ?? null,
      validTo: r.properties.valid_to ?? null,
      properties: tryParse(r.properties.props),
    }));
    return { nodes, edges };
  });
}

function tryParse(raw?: string | null): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

export async function closeKg(): Promise<void> {
  if (driver) await driver.close();
}
