import app from "./app";
import { logger } from "./lib/logger";
import { setDaemon, startDaemon } from "./lib/orchestrator";

const rawPort = process.env["PORT"];

if (!rawPort) {
  throw new Error(
    "PORT environment variable is required but was not provided.",
  );
}

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

async function main(): Promise<void> {
  // Start the Symphony-inspired orchestrator daemon before the HTTP listener
  // so /api/v1/state never reports "daemon not started" once we accept
  // traffic. If the workflow file fails to load, fail startup loudly
  // (Symphony §6.3 startup validation).
  try {
    const daemon = await startDaemon();
    setDaemon(daemon);
    logger.info("orchestrator daemon started");
  } catch (err) {
    logger.error(
      { err: (err as Error).message },
      "failed to start orchestrator daemon",
    );
    throw err;
  }

  app.listen(port, (err) => {
    if (err) {
      logger.error({ err }, "Error listening on port");
      process.exit(1);
    }
    logger.info({ port }, "Server listening");
  });
}

main().catch((err) => {
  logger.error({ err }, "fatal startup error");
  process.exit(1);
});
