import { pgTable, text, timestamp, integer } from "drizzle-orm/pg-core";

export const repoConfigTable = pgTable("repo_config", {
  id: integer("id").primaryKey(),
  owner: text("owner").notNull(),
  repo: text("repo").notNull(),
  url: text("url").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});
export type RepoConfig = typeof repoConfigTable.$inferSelect;
