import { Octokit } from "@octokit/rest";
import { logger } from "./logger";
import { db, repoConfigTable } from "@workspace/db";
import { eq } from "drizzle-orm";

const token = process.env["GITHUB_TOKEN"];

export const githubAvailable = (): boolean => Boolean(token);

function client(): Octokit {
  if (!token) throw new Error("GITHUB_TOKEN not configured");
  return new Octokit({ auth: token });
}

export async function getRepoConfig(): Promise<
  { owner: string; repo: string; url: string } | null
> {
  const rows = await db
    .select()
    .from(repoConfigTable)
    .where(eq(repoConfigTable.id, 1));
  const row = rows[0];
  if (!row) return null;
  return { owner: row.owner, repo: row.repo, url: row.url };
}

export async function setRepoConfig(cfg: {
  owner: string;
  repo: string;
  url: string;
}): Promise<void> {
  const existing = await getRepoConfig();
  if (existing) {
    await db
      .update(repoConfigTable)
      .set({ owner: cfg.owner, repo: cfg.repo, url: cfg.url })
      .where(eq(repoConfigTable.id, 1));
  } else {
    await db.insert(repoConfigTable).values({ id: 1, ...cfg });
  }
}

export async function ensureRepo(name: string, opts?: {
  description?: string;
  isPrivate?: boolean;
}): Promise<{ owner: string; repo: string; url: string }> {
  const gh = client();
  const me = await gh.users.getAuthenticated();
  const owner = me.data.login;
  try {
    const existing = await gh.repos.get({ owner, repo: name });
    return { owner, repo: name, url: existing.data.html_url };
  } catch {
    const created = await gh.repos.createForAuthenticatedUser({
      name,
      description: opts?.description ?? "Policy Misalignment Investigator feedback",
      private: opts?.isPrivate ?? false,
      auto_init: true,
    });
    return { owner, repo: name, url: created.data.html_url };
  }
}

export async function createFeedbackIssue(args: {
  title: string;
  body: string;
  labels?: string[];
}): Promise<{ url: string; number: number } | null> {
  if (!githubAvailable()) {
    logger.warn("GITHUB_TOKEN missing — skipping issue creation");
    return null;
  }
  const cfg = await getRepoConfig();
  if (!cfg) {
    logger.warn("Feedback repo not configured — skipping issue creation");
    return null;
  }
  const gh = client();
  const res = await gh.issues.create({
    owner: cfg.owner,
    repo: cfg.repo,
    title: args.title,
    body: args.body,
    labels: args.labels ?? ["agent-feedback"],
  });
  return { url: res.data.html_url, number: res.data.number };
}
