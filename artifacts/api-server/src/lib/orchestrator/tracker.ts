import { db, investigationsTable } from "@workspace/db";
import { eq, inArray } from "drizzle-orm";
import type { IssueCandidate } from "./types";

export interface IssueStateRefresh {
  id: string;
  state: string;
}

/**
 * Adapter that treats the local investigations table as Symphony's "issue
 * tracker." Implements the three required operations from §11.1.
 */
export class LocalDbTracker {
  async fetchCandidates(activeStates: string[]): Promise<IssueCandidate[]> {
    if (activeStates.length === 0) return [];
    const rows = await db
      .select()
      .from(investigationsTable)
      .where(inArray(investigationsTable.status, activeStates));
    return rows.map((r) => ({
      id: r.id,
      identifier: shortIdentifier(r.id),
      state: r.status,
      query: r.query,
      scope: r.scope,
      createdAt: r.createdAt,
    }));
  }

  async fetchByStates(states: string[]): Promise<IssueCandidate[]> {
    if (states.length === 0) return [];
    return this.fetchCandidates(states);
  }

  async fetchStatesByIds(ids: string[]): Promise<IssueStateRefresh[]> {
    if (ids.length === 0) return [];
    const rows = await db
      .select({
        id: investigationsTable.id,
        status: investigationsTable.status,
      })
      .from(investigationsTable)
      .where(inArray(investigationsTable.id, ids));
    return rows.map((r) => ({ id: r.id, state: r.status }));
  }

  async markRunning(id: string): Promise<void> {
    await db
      .update(investigationsTable)
      .set({ status: "running" })
      .where(eq(investigationsTable.id, id));
  }

  async markCompleted(id: string, summary: string | null): Promise<void> {
    await db
      .update(investigationsTable)
      .set({ status: "completed", summary, finishedAt: new Date() })
      .where(eq(investigationsTable.id, id));
  }

  async markFailed(id: string, message: string): Promise<void> {
    await db
      .update(investigationsTable)
      .set({ status: "failed", summary: message, finishedAt: new Date() })
      .where(eq(investigationsTable.id, id));
  }

  async markCancelled(id: string): Promise<void> {
    await db
      .update(investigationsTable)
      .set({ status: "cancelled", finishedAt: new Date() })
      .where(eq(investigationsTable.id, id));
  }
}

function shortIdentifier(id: string): string {
  return id.slice(0, 8);
}
