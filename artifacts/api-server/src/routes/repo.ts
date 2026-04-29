import { Router, type IRouter } from "express";
import {
  GetFeedbackRepoStatusResponse,
  InitFeedbackRepoBody,
  InitFeedbackRepoResponse,
} from "@workspace/api-zod";
import {
  ensureRepo,
  getRepoConfig,
  githubAvailable,
  setRepoConfig,
} from "../lib/github";

const router: IRouter = Router();

router.get("/repo/status", async (_req, res, next) => {
  try {
    const cfg = await getRepoConfig();
    const data = GetFeedbackRepoStatusResponse.parse({
      configured: Boolean(cfg) && githubAvailable(),
      owner: cfg?.owner ?? null,
      repo: cfg?.repo ?? null,
      url: cfg?.url ?? null,
    });
    res.json(data);
  } catch (err) {
    next(err);
  }
});

router.post("/repo/init", async (req, res, next) => {
  try {
    if (!githubAvailable()) {
      res.status(412).json({ error: "GITHUB_TOKEN not configured" });
      return;
    }
    const body = InitFeedbackRepoBody.parse(req.body);
    const out = await ensureRepo(body.name, {
      description: body.description ?? undefined,
      isPrivate: body.private,
    });
    await setRepoConfig(out);
    const data = InitFeedbackRepoResponse.parse({
      configured: true,
      owner: out.owner,
      repo: out.repo,
      url: out.url,
    });
    res.json(data);
  } catch (err) {
    next(err);
  }
});

export default router;
