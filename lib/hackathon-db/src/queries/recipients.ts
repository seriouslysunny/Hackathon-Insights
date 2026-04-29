import { hq } from "../client";

export interface RecipientHit {
  id: number;
  canonical_name: string;
  entity_type: string | null;
  bn_root: string | null;
  dataset_sources: string[];
  source_link_count: number;
  cra_profile: unknown | null;
  fed_profile: unknown | null;
  ab_profile: unknown | null;
}

export async function search(
  q: string,
  limit = 15,
): Promise<RecipientHit[]> {
  return hq<RecipientHit>(
    `SELECT id, canonical_name, entity_type, bn_root, dataset_sources,
            source_link_count, cra_profile, fed_profile, ab_profile
       FROM general.entity_golden_records
      WHERE upper(canonical_name) % upper($1)
         OR upper(canonical_name) ILIKE '%' || upper($1) || '%'
      ORDER BY source_link_count DESC
      LIMIT $2`,
    [q, limit],
  );
}

export async function getById(id: number): Promise<RecipientHit | null> {
  const rows = await hq<RecipientHit>(
    `SELECT id, canonical_name, entity_type, bn_root, dataset_sources,
            source_link_count, cra_profile, fed_profile, ab_profile
       FROM general.entity_golden_records
      WHERE id = $1`,
    [id],
  );
  return rows[0] ?? null;
}

export interface AlbertaPaymentRow {
  ministry: string | null;
  program: string | null;
  amount: string | null;
  payment_date: string | null;
  fiscal_year: string | null;
  source: "ab_grants" | "ab_contracts" | "ab_sole_source";
}

export async function albertaPaymentsForRecipient(
  recipientName: string,
  limit = 200,
): Promise<AlbertaPaymentRow[]> {
  return hq<AlbertaPaymentRow>(
    `(SELECT ministry, program, amount::text, payment_date::text,
             display_fiscal_year AS fiscal_year, 'ab_grants'::text AS source
        FROM ab.ab_grants
       WHERE upper(trim(recipient)) = upper(trim($1)))
     UNION ALL
     (SELECT ministry, NULL AS program, amount::text, NULL::text AS payment_date,
             display_fiscal_year AS fiscal_year, 'ab_contracts'::text AS source
        FROM ab.ab_contracts
       WHERE upper(trim(recipient)) = upper(trim($1)))
     UNION ALL
     (SELECT ministry, contract_services AS program, amount::text,
             start_date::text AS payment_date,
             display_fiscal_year AS fiscal_year, 'ab_sole_source'::text AS source
        FROM ab.ab_sole_source
       WHERE upper(trim(vendor)) = upper(trim($1)))
     ORDER BY fiscal_year DESC NULLS LAST, amount DESC NULLS LAST
     LIMIT $2`,
    [recipientName, limit],
  );
}
