# Review — Symphony Service Specification (Draft v1)

Source: https://github.com/openai/symphony/blob/main/SPEC.md

This review uses three severity tags:

- **[blocker]** — internally inconsistent, or will produce wrong/unsafe behavior if implemented as written.
- **[major]** — gap, ambiguity, or design choice that will likely bite implementers and operators.
- **[minor]** — wording, redundancy, or polish.

## 1. Overall assessment

The spec is unusually clear for a draft. The five-layer separation (Policy / Configuration / Coordination / Execution / Integration) is clean, the domain model has stable identifiers, RFC 2119 language is used consistently, and non-goals are stated honestly. The workspace-safety invariants in §9.5 are exactly the right shape: cwd-equality check, root-prefix containment, character-class sanitization. The decision to keep tracker writes out of the orchestrator (§11.5) is a wise scope cut.

The concerns below are mostly in three buckets: (a) overlapping/ambiguous state in the orchestrator, (b) retry/continuation semantics that don't quite line up between prose and pseudocode, and (c) operational/security defaults that should be tightened or stated explicitly.

## 2. Orchestrator state model

### 2.1 [major] `claimed` and `running` are redundant and can desync

§4.1.8 lists `running` (map), `claimed` (set), and `retry_attempts` (map) as separate fields, then asserts "single authoritative orchestrator state." In practice `claimed == keys(running) ∪ keys(retry_attempts)` is an invariant the spec relies on but never names. If the two structures drift (e.g., a worker-exit handler removes from `running` but a crash skips the `claimed` update), the orchestrator silently double-dispatches.

Suggestion: define `claimed` as a *derived* view, or call out the invariant explicitly and require it to be checked at tick boundaries.

### 2.2 [major] `completed` set grows unbounded

§4.1.8 / §16.6: `completed` is described as "bookkeeping only, not dispatch gating," and §16.6 adds the issue id on every normal worker exit. Over a long-lived service this is a slow memory leak, and the name is misleading because membership does not mean "done forever" — the next continuation retry can re-add the issue to `running`.

Suggestion: bound it (LRU, time-windowed), rename it (`recently_exited_workers`), or remove it.

### 2.3 [minor] `turn_count` resets across worker boundaries

§4.1.6: `turn_count` is "within the current worker lifetime." For an issue that goes through several continuation cycles, the dashboard will repeatedly show `turn_count: 1`, which understates the work actually done on that ticket. Consider also exposing a per-issue cumulative counter, or noting in §13 that `turn_count` is per-worker-lifetime by design.

## 3. Retry / continuation semantics

### 3.1 [blocker] Continuation vs. failure retries are not distinguishable in the retry handler

§8.4 specifies two distinct backoff regimes:

- continuation after a clean exit → fixed `1000` ms,
- failure-driven retry → `min(10000 * 2^(attempt-1), max_retry_backoff_ms)`.

§16.6 `on_worker_exit` schedules continuation as `attempt=1` with `{delay_type: continuation}`, and failure as `attempt=next_attempt_from(running_entry)` with `{error: ...}`. But the `RetryEntry` schema (§4.1.7) has no `delay_type` field, and the `schedule_retry` body is not shown. `on_retry_timer` (§16.6) does not branch on continuation vs. failure either — it simply calls `dispatch_issue(..., attempt=retry_entry.attempt)`.

Either:
- add `delay_type` (or `continuation: bool`) to `RetryEntry`, and have `schedule_retry` consume it to compute the delay, or
- reserve `attempt = null` / `attempt = 0` for continuation and let the formula key off that.

Right now the prose and the pseudocode disagree about whether a continuation can be told apart from a first retry.

### 3.2 [major] A single tracker hiccup mid-turn-loop fails the whole worker

§16.5 calls `tracker.fetch_issue_states_by_ids([issue.id])` after every turn and converts a fetch failure into `fail_worker("issue state refresh error")` — which then becomes an exponential-backoff retry. A flaky 5xx from Linear during turn 7 of a productive session burns the whole worker run, restarts the agent thread (losing context), and applies a 10s+ backoff. Top-level reconciliation already covers state refresh on the next tick.

Suggestion: treat per-turn refresh as best-effort. On failure, keep the loop running and let §8.5 reconciliation catch state changes on the next poll tick.

### 3.3 [minor] `attempt` is overloaded across two meanings

§4.1.5 says `attempt` is `null` for first run and `>=1` for "retries/continuation." §16.6 schedules every clean exit with `attempt=1`, so `attempt=1` could mean either "first retry after failure" or "first continuation after a clean exit." Templates that branch on `attempt` (§12.3 invites this) cannot distinguish a retry-after-error from a continuation-after-success. Pass `attempt_kind` (or expose it as a separate template variable) so prompts can write different guidance for each.

### 3.4 [minor] Restart resets backoff for chronically failing issues

§14.3: no persisted retry queue. An issue that has failed 8 times (`delay → 5m cap`) is treated as a fresh first attempt the moment the service restarts. §18.2 has this listed as a TODO; worth promoting to a stronger SHOULD because operators will not notice the silent reset.

## 4. Reconciliation

### 4.1 [major] Stall→retry ordering may skip terminal-state cleanup

§16.3 runs `reconcile_stalled_runs` first, which `terminate_running_issue` and queues a retry. Only afterward does it fetch tracker states. If the same issue had transitioned to terminal in the tracker since the last tick, the cleanup path that removes the workspace on terminal transition (§8.5 Part B) is not exercised because the entry is no longer in `running`. The retry timer will eventually fire, find the issue absent from candidates, and just release the claim — no cleanup.

Suggestion: either run state refresh before stall handling, or have stall-driven termination perform the same workspace-cleanup decision based on a fresh tracker state.

### 4.2 [minor] Reconciliation timing of stall vs. legitimate slow turn

§5.3.6 / §8.5: `stall_timeout_ms` defaults to 5 minutes against `last_codex_timestamp`. A long approval pause or a single tool call that legitimately takes minutes (build, test) without intermediate events can trip stall detection. Either RECOMMEND that implementations heartbeat through approval-handling events, or note that stall detection assumes the agent emits progress events at sub-`stall_timeout_ms` cadence.

## 5. Workspace lifecycle

### 5.1 [major] `after_create` failure leaves the workspace half-initialized

§9.4 says `after_create` failure is "fatal to workspace creation," but §9.3 says implementations *MAY* remove a partially-prepared directory. Because `after_create` only runs when the directory was just created (§9.2), the directory is always brand-new when this hook fires. The default should be MUST remove on failure, otherwise the next dispatch sees `created_now=false` and silently skips `after_create` on the broken directory forever.

### 5.2 [minor] `workspace_key` collision is possible across non-Linear adapters

§4.2: replace any character not in `[A-Za-z0-9._-]` with `_`. For Linear's `ABC-123` style identifiers this is fine. For adapters whose identifiers contain Unicode or punctuation, two distinct issues can collide on the same workspace path. Consider an OPTIONAL hashing strategy or suffixing the (numeric) issue id when sanitization actually changed characters.

### 5.3 [minor] `bash -lc` vs `sh -lc` inconsistency

§5.3.6 / §10.1: codex launch is `bash -lc <command>`. §9.4 hooks are `sh -lc` "or stricter equivalent such as bash -lc." Pick a consistent floor (likely `sh -lc`), or document why agent launch requires bash specifically. Either way, the spec should explicitly state Windows/non-POSIX hosts are out of scope.

## 6. Concurrency and dispatch

### 6.1 [major] Per-state vs. global concurrency interaction is ambiguous

§8.3:

> Per-state limit: `max_concurrent_agents_by_state[state]` if present (state key normalized) otherwise fallback to global limit

This reads as "per-state replaces global when present." A reader could also reasonably interpret it as "both gates apply." If two states each have their own cap of 5 and global is 10, can 5+5 run? What about 5 of state A plus 6 of state B — is the global cap binding?

Suggestion: state plainly that BOTH must hold: `running_count_global < max_concurrent_agents` AND `running_count_in_state(s) < max_concurrent_agents_by_state.get(s, max_concurrent_agents)`.

### 6.2 [minor] Priority sort doesn't define behavior for `0` or negative

§8.2: "1..4 are preferred; null/unknown sorts last." Linear historically uses `0` for "no priority." Either say `0` is treated as null, or make the rule explicit: "priorities ≥ 1 are sorted ascending; everything else (null, 0, negative) sorts last."

### 6.3 [minor] `agent.max_turns` reload is unspecified

§5.3.5: `max_concurrent_agents` and `max_retry_backoff_ms` "SHOULD be re-applied at runtime." `max_turns` is silent on this. Spec should say whether changes apply to in-flight workers, only to new workers, or are restart-required.

## 7. Agent runner / coding-agent protocol

### 7.1 [major] `turn_input_required` is mapped to an error class but §10.5 allows non-error handling

§10.6 lists `turn_input_required` in the recommended error categories. §10.5 says implementations MAY satisfy, surface, auto-resolve, or fail. If an implementation auto-resolves it, classifying it under "Error mapping" is misleading — it's a turn outcome, and only some implementations treat it as an error. Either move it out of the error list with a note, or make it explicitly OPTIONAL/policy-dependent in §10.6.

### 7.2 [minor] Codex version isn't pinned anywhere

§5.3.6 / §10 keep deferring to "the targeted Codex app-server version" and even point at `codex app-server generate-json-schema`. Sensible for forward compat, but conformance becomes untestable without naming a version. Recommend a small "Conformance Profile" appendix that pins the Codex app-server schema version a given Symphony release was tested against.

### 7.3 [minor] Termination semantics aren't specified

§8.5 Part B ("terminate worker"): how? SIGTERM with grace period before SIGKILL? Sync vs. fire-and-forget? Implementations will diverge. RECOMMEND a default (e.g., "SIGTERM, then SIGKILL after `hooks.timeout_ms` if still alive").

## 8. Security & safety

### 8.1 [major] Tighten the wording on `WORKFLOW.md` as a code-execution surface

§15.4 correctly says hooks are fully trusted. But because `WORKFLOW.md` lives in-repo (§1, §2.1), anyone who can land a PR on the operator's repo can run shell on the orchestrator host the moment that branch is checked out. This is fine in trusted single-tenant deployments but explosive in any multi-contributor setting. Recommend an explicit MUST: "Implementations MUST NOT auto-load `WORKFLOW.md` from untrusted refs (e.g., PR branches from forks). Only branches whose CODEOWNERS / approval policy you trust to run shell on the orchestrator host."

### 8.2 [major] HTTP API has no auth story

§13.7: loopback default is good, but `POST /api/v1/refresh` mutates scheduler behavior and there's no auth/CSRF guidance. If anyone configures a non-loopback bind they expose unauthenticated operational triggers. RECOMMEND bearer-token or local-socket auth, and at minimum call out the risk explicitly.

### 8.3 [major] `linear_graphql` has no scoping primitive

§10.5 / §15.5: hardening guidance suggests narrowing the tool, but the contract itself accepts any GraphQL document. Operators have no spec-level lever short of forking the implementation. Consider an OPTIONAL `linear_graphql.allowed_operations` allowlist (operation name patterns or query-hash allowlist), or a "read-only" flag that rejects mutations.

### 8.4 [minor] Refresh endpoint coalescing is unspecified

§13.7.2: "implementations MAY coalesce repeated requests" is the only DoS guard. RECOMMEND a default coalescing window (e.g., one in-flight refresh at a time, additional requests get `coalesced: true`).

## 9. Tracker integration

### 9.1 [minor] `tracker.endpoint` `$VAR` indirection is unclear

§5.3.1 explicitly mentions `$VAR_NAME` indirection for `tracker.api_key` only. §6.1 says "Resolve `$VAR_NAME` indirection only for config values that explicitly contain `$VAR_NAME`," which technically covers any string. But §6.4 cheat sheet lists `tracker.endpoint` as a plain string. Add a one-line note that `tracker.endpoint` MAY use `$VAR` indirection (or explicitly forbid it).

### 9.2 [minor] `terminal_states` lists both `"Cancelled"` and `"Canceled"`

§5.3.1 / §6.4. §4.2 normalizes states to lowercase for comparison, so the two spellings collapse to the same token. Listing both implies case-sensitive matching, which contradicts §4.2. Either drop the duplicate or note it's purely for legibility.

### 9.3 [minor] Empty `terminal_states` is silently a no-op for startup cleanup

§17.3 / §8.6: `fetch_issues_by_states([])` returns empty without an API call. Combined with a misconfigured empty `terminal_states`, startup cleanup silently does nothing. Worth flagging as a validation warning.

## 10. Observability

### 10.1 [minor] `session_id = <thread_id>-<turn_id>` is not unambiguously parseable

§4.2: if `thread_id` ever contains `-` (UUIDs do), splitting on `-` to recover the parts is ambiguous. Not a bug today, but anything that round-trips through this format should be careful. Consider a different separator (`/`, `:`) or document that the format is one-way.

### 10.2 [minor] Token-accounting "lenient field extraction" is risky

§13.5: "Extract input/output/total token counts leniently from common field names." Lenient extraction tends to drift between Codex versions and bake in subtle bugs. If the targeted Codex version is pinned (see 7.2), this can become explicit.

## 11. Smaller items

- **§5.2** "Prompt body is trimmed before use" — define which whitespace (`strip()` vs. only leading newline). Matters for templates that expect leading indentation.
- **§5.3.6** `stall_timeout_ms <= 0 disables` is buried. Promote to the cheat sheet.
- **§16.5** `if turn_number >= max_turns: break` — this happens *before* checking whether the issue still needs work, but the worker exits and schedules a 1s continuation retry anyway, which spawns a fresh thread. Note explicitly that `max_turns` resets the agent thread (intentional? token-budget-driven?).
- **§17.4** "Abnormal worker exit increments retries with 10s-based exponential backoff" — the formula in §8.4 starts at `10000 * 2^0 = 10000ms` for `attempt=1`, so first retry is 10s, second 20s, third 40s. Worth showing the table of effective delays.
- **§18.2** TODOs (persistent retry queue, tracker write APIs, pluggable adapters) should reference issue numbers if they exist; otherwise they tend to rot in spec text.

## 12. Summary of suggested changes

Highest leverage (strongly recommend before v1 final):

1. Resolve continuation vs. failure-retry ambiguity in `RetryEntry` and `on_retry_timer` (§3.1).
2. Reorder reconciliation so terminal-state cleanup is not skipped when a stall fires in the same tick (§4.1).
3. Make `after_create` failure MUST remove the directory (§5.1).
4. State plainly that per-state and global concurrency caps both apply (§6.1).
5. Make per-turn tracker refresh failure non-fatal to the worker (§3.2).
6. Add explicit auth/scoping guidance for the HTTP API and `linear_graphql` (§8.2, §8.3).
7. Tighten the `WORKFLOW.md`-is-code-execution warning into a MUST about untrusted refs (§8.1).

Medium leverage:

8. Bound or rename `completed` (§2.2).
9. Pass `attempt_kind` to templates (§3.3).
10. Pin a Codex app-server schema version per Symphony release (§7.2).
11. Document termination semantics (§7.3).
