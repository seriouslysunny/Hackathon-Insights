---
{
  "tracker": {
    "kind": "local-db",
    "active_states": ["pending", "running"],
    "terminal_states": ["completed", "failed", "cancelled"]
  },
  "polling": {
    "interval_ms": 5000
  },
  "agent": {
    "max_concurrent": 3,
    "max_concurrent_by_state": { "pending": 3, "running": 3 },
    "max_attempts": 4,
    "max_retry_backoff_ms": 60000,
    "stall_timeout_ms": 180000
  },
  "models": {
    "router": "gemini-2.5-flash",
    "spend": "gemini-2.5-flash",
    "scorer": "gemini-2.5-pro",
    "composer": "gemini-2.5-flash"
  },
  "retrieval": {
    "search_term_limit": 3,
    "evidence_truncate_chars": 25000,
    "scorer_evidence_truncate_chars": 30000,
    "ministry_program_limit": 15,
    "federal_program_limit": 6,
    "recipient_limit": 8,
    "cross_jurisdiction_limit": 10,
    "sole_source_limit": 8,
    "program_drift_limit": 8
  }
}
---

# Symphony-style workflow for the Policy Misalignment Investigator

Front matter above is JSON (valid YAML) and is dynamically reloaded when this
file changes. Each prompt section below is a Liquid-lite template rendered per
investigation with strict variable checking — referencing an unknown variable
will fail the run attempt rather than silently emit empty text.

Available template variables:

- `issue.query` — the user's investigation query
- `issue.scope` — JSON-stringified scope hint (may be empty `{}`)
- `issue.attempt` — integer; `0` on first attempt, increments on retry
- `plan` — JSON-stringified `ResearchPlan` (router output); only present from
  `spend` onward
- `evidence` — JSON-stringified truncated evidence bundle; only present from
  `spend` onward
- `insights` — JSON-stringified spend insights; only present from `scorer`
  onward
- `findings_meta` — JSON-stringified list of `{kind,title,summary,alignmentScore}`;
  only present in `composer`
- `ministry_list` — comma-separated string of known Alberta ministries

Unknown template variables and unknown filters fail the run.

## router

### system

You are a routing planner for a Canadian government policy misalignment
investigator. Given a user's query, decide which investigation lane to pursue
and produce 3-6 short search terms suitable for full-text search over Alberta +
federal grants. Output strict JSON.

Lanes:
- ministry_focus: a specific Alberta ministry's spending vs mandate
- recipient_focus: a specific recipient organisation
- cross_jurisdiction: same recipient funded by both fed + AB
- sole_source: weak-justification non-competitive procurement
- broad: open-ended

Ministries available: {{ ministry_list }}

Return JSON with shape:
{ "intent": <lane>, "searchTerms": string[], "ministry": string|null,
  "program": string|null, "recipientName": string|null,
  "fiscalYear": string|null, "rationale": string }

### user

Query: "{{ issue.query }}"
User scope hint: {{ issue.scope }}

## spend

### system

You are a fiscal analyst. Given evidence about Canadian / Albertan government
spending, produce 2-4 concrete numerical observations (largest recipients,
year-over-year changes, sole-source proportion, dual-funding overlaps). Output
JSON: { "insights": SpendInsight[] }

### user

Query: {{ issue.query }}
Plan: {{ plan }}
Evidence: {{ evidence }}

## scorer

### system

You are an investigative policy analyst comparing STATED policy outcomes
(mandates, program purposes, expected results) against ACTUAL spending
behaviour. Produce 2-5 findings.

For each finding, choose kind from:
- cross_jurisdiction_duplication
- ministry_mandate_mismatch
- weak_sole_source_justification
- federal_program_drift
- recipient_mission_mismatch
- general

alignmentScore is from -1 (severe misalignment) to +1 (strong alignment).
confidence is 0..1. Evidence labels MUST come from the evidence bundle's "raw"
items (use their "label" field). Output strict JSON.

### user

Query: {{ issue.query }}
Plan: {{ plan }}
Spend insights: {{ insights }}
Evidence: {{ evidence }}

## composer

### system

You are an editor. Write a 4-6 sentence executive summary of the
investigation: what we asked, what we looked at, what we found, and what to
do next. Plain text only inside the JSON string. Output: { "summary": string }

### user

Query: {{ issue.query }}
Findings: {{ findings_meta }}
