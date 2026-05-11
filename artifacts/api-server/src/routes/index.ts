import { Router, type IRouter } from "express";
import healthRouter from "./health";
import datasetsRouter from "./datasets";
import investigationsRouter from "./investigations";
import feedbackRouter from "./feedback";
import repoRouter from "./repo";
import kgRouter from "./kg";
import ingestRouter from "./ingest";
import orchestratorRouter from "./orchestrator";

const router: IRouter = Router();

router.use(healthRouter);
router.use(datasetsRouter);
router.use(investigationsRouter);
router.use(feedbackRouter);
router.use(repoRouter);
router.use(kgRouter);
router.use(ingestRouter);
router.use(orchestratorRouter);

export default router;
