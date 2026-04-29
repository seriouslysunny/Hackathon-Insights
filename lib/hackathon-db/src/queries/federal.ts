import { hq } from "../client";

export interface FedGrant {
  id: number;
  ref_number: string | null;
  agreement_type: string | null;
  recipient_legal_name: string | null;
  recipient_operating_name: string | null;
  recipient_province: string | null;
  recipient_city: string | null;
  prog_name_en: string | null;
  prog_purpose_en: string | null;
  agreement_title_en: string | null;
  description_en: string | null;
  expected_results_en: string | null;
  agreement_value: string | null;
  agreement_start_date: string | null;
  agreement_end_date: string | null;
  org: string | null;
}

export async function searchPrograms(
  query: string,
  limit = 20,
): Promise<{
  prog_name_en: string;
  count: number;
  total_value: string;
  example_purpose: string | null;
  example_expected_results: string | null;
}[]> {
  return hq(
    `SELECT prog_name_en,
            count(*)::int AS count,
            sum(agreement_value)::text AS total_value,
            max(prog_purpose_en) AS example_purpose,
            max(expected_results_en) AS example_expected_results
       FROM fed.grants_contributions
      WHERE prog_name_en IS NOT NULL
        AND (prog_name_en ILIKE '%' || $1 || '%'
             OR prog_purpose_en ILIKE '%' || $1 || '%'
             OR expected_results_en ILIKE '%' || $1 || '%')
      GROUP BY prog_name_en
      ORDER BY sum(agreement_value) DESC NULLS LAST
      LIMIT $2`,
    [query, limit],
  );
}

export async function recipientsForAlbertaProgram(
  programQuery: string,
  limit = 50,
): Promise<FedGrant[]> {
  return hq<FedGrant>(
    `SELECT _id AS id, ref_number, agreement_type, recipient_legal_name,
            recipient_operating_name, recipient_province, recipient_city,
            prog_name_en, prog_purpose_en, agreement_title_en, description_en,
            expected_results_en, agreement_value::text,
            agreement_start_date::text, agreement_end_date::text,
            null AS org
       FROM fed.grants_contributions
      WHERE recipient_province = 'AB'
        AND (prog_name_en ILIKE '%' || $1 || '%'
             OR description_en ILIKE '%' || $1 || '%'
             OR expected_results_en ILIKE '%' || $1 || '%')
      ORDER BY agreement_value DESC NULLS LAST
      LIMIT $2`,
    [programQuery, limit],
  );
}

export async function getById(id: number): Promise<FedGrant | null> {
  const rows = await hq<FedGrant>(
    `SELECT _id AS id, ref_number, agreement_type, recipient_legal_name,
            recipient_operating_name, recipient_province, recipient_city,
            prog_name_en, prog_purpose_en, agreement_title_en, description_en,
            expected_results_en, agreement_value::text,
            agreement_start_date::text, agreement_end_date::text,
            null AS org
       FROM fed.grants_contributions
      WHERE _id = $1
      LIMIT 1`,
    [id],
  );
  return rows[0] ?? null;
}
