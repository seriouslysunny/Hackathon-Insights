import { Router, type IRouter } from "express";
import {
  alignment as alignmentQ,
  federal as federalQ,
  hq,
  ministries as ministriesQ,
} from "@workspace/hackathon-db";
import {
  GetDatasetSummaryResponse,
  ListMinistriesResponse,
  ListMinistryProgramsResponse,
  ListProgramDriftResponse,
  ListWeakSoleSourceResponse,
  SearchFederalProgramsResponse,
  SearchRecipientsResponse,
} from "@workspace/api-zod";

const router: IRouter = Router();

router.get("/datasets/summary", async (_req, res, next) => {
  try {
    const counts = await hq<{ table: string; n: string }>(`
      SELECT 'ab.ab_grants' AS table, count(*)::text AS n FROM ab.ab_grants
      UNION ALL SELECT 'ab.ab_contracts', count(*)::text FROM ab.ab_contracts
      UNION ALL SELECT 'ab.ab_sole_source', count(*)::text FROM ab.ab_sole_source
      UNION ALL SELECT 'fed.grants_contributions', count(*)::text FROM fed.grants_contributions
      UNION ALL SELECT 'cra.cra_identification', count(*)::text FROM cra.cra_identification
      UNION ALL SELECT 'general.entity_golden_records', count(*)::text FROM general.entity_golden_records
    `);
    const ministryCount = (
      await hq<{ n: string }>(
        "SELECT count(*)::text AS n FROM general.ministries WHERE is_active = true",
      )
    )[0]?.n;
    const fedDeptCount = (
      await hq<{ n: string }>(
        "SELECT count(distinct owner_org_title)::text AS n FROM fed.grants_contributions",
      )
    )[0]?.n;
    const data = GetDatasetSummaryResponse.parse({
      counts: Object.fromEntries(
        counts.map((r) => [r.table, Number(r.n)]),
      ),
      ministries: Number(ministryCount ?? 0),
      federalDepartments: Number(fedDeptCount ?? 0),
      notes:
        "Live read-replica of the Agency 2026 hackathon database. All counts are real.",
    });
    res.json(data);
  } catch (err) {
    next(err);
  }
});

router.get("/datasets/ministries", async (_req, res, next) => {
  try {
    const rows = await ministriesQ.listAuthoritative();
    const data = ListMinistriesResponse.parse(
      rows.map((r) => ({
        shortName: r.short_name,
        name: r.name,
        description: r.description,
        minister: r.minister,
        deputyMinister: r.deputy_minister,
        effectiveFrom: r.effective_from,
        isActive: r.is_active,
      })),
    );
    res.json(data);
  } catch (err) {
    next(err);
  }
});

router.get("/datasets/ministries/:name/programs", async (req, res, next) => {
  try {
    const { name } = req.params;
    const fy = typeof req.query["fiscalYear"] === "string"
      ? req.query["fiscalYear"]
      : undefined;
    const rows = await ministriesQ.topPrograms(name, fy, 25);
    const data = ListMinistryProgramsResponse.parse(
      rows.map((r) => ({
        program: r.program,
        ministry: r.ministry,
        displayFiscalYear: r.display_fiscal_year,
        count: r.count,
        totalAmount: r.total_amount,
      })),
    );
    res.json(data);
  } catch (err) {
    next(err);
  }
});

router.get("/datasets/federal/programs", async (req, res, next) => {
  try {
    const q = String(req.query["q"] ?? "");
    if (!q) {
      res.status(400).json({ error: "q is required" });
      return;
    }
    const rows = await federalQ.searchPrograms(q, 25);
    const data = SearchFederalProgramsResponse.parse(
      rows.map((r) => ({
        progName: r.prog_name_en,
        count: r.count,
        totalValue: r.total_value,
        examplePurpose: r.example_purpose,
        exampleExpectedResults: r.example_expected_results,
      })),
    );
    res.json(data);
  } catch (err) {
    next(err);
  }
});

router.get("/datasets/recipients/search", async (req, res, next) => {
  try {
    const q = String(req.query["q"] ?? "");
    if (!q) {
      res.status(400).json({ error: "q is required" });
      return;
    }
    const rows = await (
      await import("@workspace/hackathon-db")
    ).recipients.search(q, 15);
    const data = SearchRecipientsResponse.parse(
      rows.map((r) => ({
        id: r.id,
        canonicalName: r.canonical_name,
        entityType: r.entity_type,
        bnRoot: r.bn_root,
        datasetSources: r.dataset_sources,
        sourceLinkCount: r.source_link_count,
        craProfile: r.cra_profile,
        fedProfile: r.fed_profile,
        abProfile: r.ab_profile,
      })),
    );
    res.json(data);
  } catch (err) {
    next(err);
  }
});

router.get("/datasets/sole-source/weak", async (_req, res, next) => {
  try {
    const rows = await alignmentQ.weakSoleSourceJustifications(25);
    const data = ListWeakSoleSourceResponse.parse(
      rows.map((r) => ({
        id: r.id,
        ministry: r.ministry,
        vendor: r.vendor,
        amount: r.amount,
        startDate: r.start_date,
        contractServices: r.contract_services,
        permittedSituations: r.permitted_situations,
        justificationChars: r.justification_chars,
      })),
    );
    res.json(data);
  } catch (err) {
    next(err);
  }
});

router.get("/datasets/federal/program-drift", async (_req, res, next) => {
  try {
    const rows = await alignmentQ.federalProgramDrift(25);
    const data = ListProgramDriftResponse.parse(
      rows.map((r) => ({
        progName: r.prog_name_en,
        variants: r.variants,
        totalValue: r.total_value,
        earliestYear: r.earliest_year,
        latestYear: r.latest_year,
      })),
    );
    res.json(data);
  } catch (err) {
    next(err);
  }
});

export default router;
