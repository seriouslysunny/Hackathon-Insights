import { hq } from "../client";

/**
 * Cross-jurisdiction duplication candidates: entities funded by both federal
 * and provincial sources for related stated purposes. The intent is to surface
 * possible duplicate funding for the same outcome — a strong policy-misalignment
 * signal.
 */
export interface CrossJurisdictionRow {
  entity_id: number;
  canonical_name: string;
  ab_total: string | null;
  fed_total: string | null;
  ab_grant_count: number | null;
  fed_grant_count: number | null;
  ab_top_ministries: unknown;
  fed_top_departments: unknown;
}

export async function crossJurisdictionRecipients(
  searchTerm: string,
  limit = 25,
): Promise<CrossJurisdictionRow[]> {
  return hq<CrossJurisdictionRow>(
    `SELECT id AS entity_id,
            canonical_name,
            (ab_profile->>'total_grants')::text AS ab_total,
            (fed_profile->>'total_grants')::text AS fed_total,
            (ab_profile->>'grant_count')::int AS ab_grant_count,
            (fed_profile->>'grant_count')::int AS fed_grant_count,
            ab_profile->'top_ministries' AS ab_top_ministries,
            fed_profile->'top_departments' AS fed_top_departments
       FROM general.entity_golden_records
      WHERE 'ab' = ANY(dataset_sources)
        AND 'fed' = ANY(dataset_sources)
        AND ($1 = '' OR canonical_name ILIKE '%' || $1 || '%')
      ORDER BY ((COALESCE((ab_profile->>'total_grants')::numeric, 0)
                + COALESCE((fed_profile->>'total_grants')::numeric, 0)))
               DESC NULLS LAST
      LIMIT $2`,
    [searchTerm, limit],
  );
}

/**
 * Sole-source contracts whose justification text is short or generic — a
 * proxy for weak justification of non-competitive procurement.
 */
export interface WeakSoleSourceRow {
  id: string;
  ministry: string | null;
  vendor: string | null;
  amount: string | null;
  start_date: string | null;
  contract_services: string | null;
  permitted_situations: string | null;
  justification_chars: number;
}

export async function weakSoleSourceJustifications(
  limit = 25,
): Promise<WeakSoleSourceRow[]> {
  return hq<WeakSoleSourceRow>(
    `SELECT id::text, ministry, vendor, amount::text, start_date::text,
            contract_services, permitted_situations,
            COALESCE(length(permitted_situations), 0) AS justification_chars
       FROM ab.ab_sole_source
      WHERE amount IS NOT NULL
      ORDER BY (amount * 1.0 / GREATEST(COALESCE(length(permitted_situations), 1), 1))
               DESC NULLS LAST
      LIMIT $1`,
    [limit],
  );
}

/**
 * Ministry-mandate vs spending pattern: pulls top recipients of a ministry's
 * grants alongside the ministry's stated description so an LLM can score
 * whether the funded recipients align with the mandate.
 */
export interface MandateVsSpendingRow {
  ministry: string;
  description: string | null;
  recipient: string;
  total_amount: string;
  grant_count: number;
  programs_seen: number;
}

export async function mandateVsTopRecipients(
  ministryName: string,
  fiscalYear: string | null,
  limit = 30,
): Promise<MandateVsSpendingRow[]> {
  return hq<MandateVsSpendingRow>(
    `WITH m AS (
        SELECT name AS ministry, description
          FROM general.ministries
         WHERE upper(name) = upper($1) OR upper(short_name) = upper($1)
         LIMIT 1
     )
     SELECT m.ministry, m.description, g.recipient,
            sum(g.amount)::text AS total_amount,
            count(*)::int AS grant_count,
            count(DISTINCT g.program)::int AS programs_seen
       FROM ab.ab_grants g, m
      WHERE upper(g.ministry) = upper(m.ministry)
        AND ($2 IS NULL OR g.display_fiscal_year = $2)
      GROUP BY m.ministry, m.description, g.recipient
      ORDER BY sum(g.amount) DESC NULLS LAST
      LIMIT $3`,
    [ministryName, fiscalYear, limit],
  );
}

/**
 * Stated-purpose drift across years for federal programs. Highlights programs
 * whose description/expected_results changed substantially while the program
 * name stayed the same (a classic mandate-creep signal).
 */
export interface ProgramDriftRow {
  prog_name_en: string;
  variants: number;
  total_value: string;
  earliest_year: number | null;
  latest_year: number | null;
}

export async function federalProgramDrift(
  limit = 25,
): Promise<ProgramDriftRow[]> {
  return hq<ProgramDriftRow>(
    `SELECT prog_name_en,
            count(DISTINCT prog_purpose_en)::int AS variants,
            sum(agreement_value)::text AS total_value,
            min(extract(year from agreement_start_date))::int AS earliest_year,
            max(extract(year from agreement_start_date))::int AS latest_year
       FROM fed.grants_contributions
      WHERE prog_name_en IS NOT NULL AND prog_purpose_en IS NOT NULL
      GROUP BY prog_name_en
     HAVING count(DISTINCT prog_purpose_en) >= 3
      ORDER BY sum(agreement_value) DESC NULLS LAST
      LIMIT $1`,
    [limit],
  );
}
