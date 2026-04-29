import {
  pgTable,
  uuid,
  text,
  timestamp,
  jsonb,
  integer,
  doublePrecision,
} from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

export const investigationsTable = pgTable("investigations", {
  id: uuid("id").primaryKey().defaultRandom(),
  query: text("query").notNull(),
  scope: jsonb("scope"),
  status: text("status").notNull().default("pending"),
  summary: text("summary"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  finishedAt: timestamp("finished_at"),
});

export const insertInvestigationSchema = createInsertSchema(
  investigationsTable,
).omit({ id: true, createdAt: true, finishedAt: true });
export type Investigation = typeof investigationsTable.$inferSelect;
export type InsertInvestigation = z.infer<typeof insertInvestigationSchema>;

export const agentStepsTable = pgTable("agent_steps", {
  id: uuid("id").primaryKey().defaultRandom(),
  investigationId: uuid("investigation_id")
    .notNull()
    .references(() => investigationsTable.id, { onDelete: "cascade" }),
  agentName: text("agent_name").notNull(),
  status: text("status").notNull().default("pending"),
  input: jsonb("input"),
  output: jsonb("output"),
  startedAt: timestamp("started_at"),
  finishedAt: timestamp("finished_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});
export type AgentStep = typeof agentStepsTable.$inferSelect;

export const findingsTable = pgTable("findings", {
  id: uuid("id").primaryKey().defaultRandom(),
  investigationId: uuid("investigation_id")
    .notNull()
    .references(() => investigationsTable.id, { onDelete: "cascade" }),
  kind: text("kind").notNull(),
  title: text("title").notNull(),
  summary: text("summary"),
  alignmentScore: doublePrecision("alignment_score").notNull().default(0),
  confidence: doublePrecision("confidence").notNull().default(0),
  evidence: jsonb("evidence").notNull().default("[]"),
  rawPayload: jsonb("raw_payload"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});
export type Finding = typeof findingsTable.$inferSelect;

export const feedbackTable = pgTable("feedback", {
  id: uuid("id").primaryKey().defaultRandom(),
  investigationId: uuid("investigation_id")
    .notNull()
    .references(() => investigationsTable.id, { onDelete: "cascade" }),
  findingId: uuid("finding_id")
    .notNull()
    .references(() => findingsTable.id, { onDelete: "cascade" }),
  vote: text("vote").notNull(),
  comment: text("comment"),
  rawPayload: jsonb("raw_payload"),
  githubIssueUrl: text("github_issue_url"),
  githubIssueNumber: integer("github_issue_number"),
  kgFactId: text("kg_fact_id"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});
export type Feedback = typeof feedbackTable.$inferSelect;

export const ingestedDocsTable = pgTable("ingested_docs", {
  id: uuid("id").primaryKey().defaultRandom(),
  title: text("title").notNull(),
  kind: text("kind").notNull().default("policy"),
  sourceUrl: text("source_url"),
  body: text("body").notNull(),
  entityCount: integer("entity_count").notNull().default(0),
  edgeCount: integer("edge_count").notNull().default(0),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});
export type IngestedDoc = typeof ingestedDocsTable.$inferSelect;
