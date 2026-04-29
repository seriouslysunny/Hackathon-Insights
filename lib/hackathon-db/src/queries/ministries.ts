import { hq } from "../client";

export interface Ministry {
  short_name: string | null;
  name: string;
  description: string | null;
  minister: string | null;
  deputy_minister: string | null;
  effective_from: string | null;
  is_active: boolean | null;
}

export interface MinistryFiscalSummary {
  ministry: string;
  display_fiscal_year: string;
  count: number;
  total_amount: string;
}

export interface ProgramSummary {
  program: string;
  ministry: string;
  display_fiscal_year: string;
  count: number;
  total_amount: string;
}

export async function listAuthoritative(): Promise<Ministry[]> {
  return hq<Ministry>(
    `SELECT short_name, name, description, minister, deputy_minister,
            effective_from::text AS effective_from, is_active
       FROM general.ministries
      WHERE is_active = true
      ORDER BY name`,
  );
}

export async function getByName(name: string): Promise<Ministry | null> {
  const rows = await hq<Ministry>(
    `SELECT short_name, name, description, minister, deputy_minister,
            effective_from::text AS effective_from, is_active
       FROM general.ministries
      WHERE upper(name) = upper($1) OR upper(short_name) = upper($1)
      LIMIT 1`,
    [name],
  );
  return rows[0] ?? null;
}

export async function fiscalSummary(
  ministry: string,
): Promise<MinistryFiscalSummary[]> {
  return hq<MinistryFiscalSummary>(
    `SELECT ministry, display_fiscal_year, count, total_amount::text
       FROM ab.ab_grants_ministries
      WHERE upper(ministry) = upper($1)
      ORDER BY display_fiscal_year DESC`,
    [ministry],
  );
}

export async function topPrograms(
  ministry: string,
  fiscalYear?: string,
  limit = 25,
): Promise<ProgramSummary[]> {
  if (fiscalYear) {
    return hq<ProgramSummary>(
      `SELECT program, ministry, display_fiscal_year, count, total_amount::text
         FROM ab.ab_grants_programs
        WHERE upper(ministry) = upper($1)
          AND display_fiscal_year = $2
        ORDER BY total_amount DESC NULLS LAST
        LIMIT $3`,
      [ministry, fiscalYear, limit],
    );
  }
  return hq<ProgramSummary>(
    `SELECT program, ministry, display_fiscal_year, count, total_amount::text
       FROM ab.ab_grants_programs
      WHERE upper(ministry) = upper($1)
      ORDER BY total_amount DESC NULLS LAST
      LIMIT $2`,
    [ministry, limit],
  );
}
