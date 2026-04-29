import pg from "pg";

const { Pool } = pg;

if (!process.env["HACKATHON_DB_URL"]) {
  throw new Error(
    "HACKATHON_DB_URL must be set to query the Agency 2026 hackathon dataset.",
  );
}

export const hackathonPool: pg.Pool = new Pool({
  connectionString: process.env["HACKATHON_DB_URL"],
  ssl: { rejectUnauthorized: false },
  max: 6,
  idleTimeoutMillis: 30_000,
  statement_timeout: 30_000,
});

export async function hq<T extends pg.QueryResultRow = pg.QueryResultRow>(
  text: string,
  params?: ReadonlyArray<unknown>,
): Promise<T[]> {
  const res = await hackathonPool.query<T>(text, params as unknown[]);
  return res.rows;
}
