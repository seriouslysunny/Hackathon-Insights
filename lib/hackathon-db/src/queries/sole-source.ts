import { hq } from "../client";

export interface SoleSourceRow {
  id: string;
  ministry: string | null;
  vendor: string | null;
  contract_number: string | null;
  contract_services: string | null;
  permitted_situations: string | null;
  amount: string | null;
  start_date: string | null;
  end_date: string | null;
  display_fiscal_year: string | null;
}

export async function search(
  q: string,
  limit = 25,
): Promise<SoleSourceRow[]> {
  return hq<SoleSourceRow>(
    `SELECT id::text, ministry, vendor, contract_number, contract_services,
            permitted_situations, amount::text, start_date::text, end_date::text,
            display_fiscal_year
       FROM ab.ab_sole_source
      WHERE ($1 = ''
             OR vendor ILIKE '%' || $1 || '%'
             OR contract_services ILIKE '%' || $1 || '%'
             OR ministry ILIKE '%' || $1 || '%')
      ORDER BY amount DESC NULLS LAST
      LIMIT $2`,
    [q, limit],
  );
}
