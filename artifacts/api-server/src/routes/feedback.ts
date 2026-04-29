import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import {
  feedbackTable,
  findingsTable,
  investigationsTable,
} from "@workspace/db";
import { eq } from "drizzle-orm";
import {
  SubmitFeedbackBody,
  SubmitFeedbackResponse,
} from "@workspace/api-zod";
import { createFeedbackIssue, githubAvailable, getRepoConfig } from "../lib/github";
import { kgAvailable, upsertEdge, upsertNode } from "../lib/kg";

const router: IRouter = Router();

router.post("/feedback", async (req, res, next) => {
  try {
    const body = SubmitFeedbackBody.parse(req.body);
    const [inv] = await db
      .select()
      .from(investigationsTable)
      .where(eq(investigationsTable.id, body.investigationId));
    const [finding] = await db
      .select()
      .from(findingsTable)
      .where(eq(findingsTable.id, body.findingId));
    if (!inv || !finding) {
      res.status(404).json({ error: "investigation or finding not found" });
      return;
    }

    const [row] = await db
      .insert(feedbackTable)
      .values({
        investigationId: body.investigationId,
        findingId: body.findingId,
        vote: body.vote,
        comment: body.comment ?? null,
        rawPayload: { finding, comment: body.comment, submittedAt: new Date().toISOString() },
      })
      .returning();
    if (!row) throw new Error("feedback insert failed");

    let issueUrl: string | null = null;
    let issueNumber: number | null = null;
    if (githubAvailable() && (await getRepoConfig())) {
      const issue = await createFeedbackIssue({
        title: `[${body.vote.toUpperCase()}] ${finding.title}`,
        body: renderIssueBody({
          investigation: inv,
          finding,
          vote: body.vote,
          comment: body.comment ?? null,
        }),
        labels: ["agent-feedback", body.vote === "up" ? "thumbs-up" : "thumbs-down"],
      }).catch(() => null);
      if (issue) {
        issueUrl = issue.url;
        issueNumber = issue.number;
        await db
          .update(feedbackTable)
          .set({ githubIssueUrl: issue.url, githubIssueNumber: issue.number })
          .where(eq(feedbackTable.id, row.id));
      }
    }

    let kgUpdated = false;
    if (kgAvailable()) {
      try {
        const fbId = `feedback:${row.id}`;
        await upsertNode({
          id: fbId,
          label: `${body.vote === "up" ? "👍" : "👎"} ${finding.title}`,
          kind: "HumanFeedback",
          properties: {
            vote: body.vote,
            comment: body.comment,
            issueUrl,
          },
        });
        await upsertEdge({
          id: `fb-finding:${row.id}`,
          from: fbId,
          to: `finding:${finding.id}`,
          kind: body.vote === "up" ? "VERIFIED_BY" : "CONTRADICTS",
        });
        kgUpdated = true;
      } catch {
        kgUpdated = false;
      }
    }

    const data = SubmitFeedbackResponse.parse({
      id: row.id,
      vote: row.vote,
      issueUrl,
      issueNumber,
      kgUpdated,
    });
    res.json(data);
  } catch (err) {
    next(err);
  }
});

function renderIssueBody(args: {
  investigation: typeof investigationsTable.$inferSelect;
  finding: typeof findingsTable.$inferSelect;
  vote: "up" | "down";
  comment: string | null;
}): string {
  const { investigation, finding, vote, comment } = args;
  return [
    `**Vote**: ${vote === "up" ? "👍 supports finding" : "👎 disputes finding"}`,
    "",
    `**Investigation**: ${investigation.query}`,
    `**Investigation ID**: \`${investigation.id}\``,
    `**Finding**: ${finding.title}`,
    `**Kind**: \`${finding.kind}\``,
    `**Alignment score**: ${finding.alignmentScore}`,
    `**Confidence**: ${finding.confidence}`,
    "",
    "**Summary**",
    finding.summary ?? "(none)",
    "",
    comment ? `**Reviewer comment**\n\n${comment}` : "",
    "",
    "<details><summary>Raw payload</summary>",
    "",
    "```json",
    JSON.stringify({ finding, investigation }, null, 2),
    "```",
    "",
    "</details>",
  ].join("\n");
}

export default router;
