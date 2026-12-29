# Atlas doc-tools fix — RESULT (2026-12-29)

**Status: DEPLOYED AND LIVE-VERIFIED.**
Production: https://wwdc-mcp.smatdesigns.com/mcp
Release SHA: `2b3e781bc2607a718fe733d3bd7be01d70e34c0b`
Corpus: `2ff79fa6f59574dc922c69372310d73015d8dafef3987cd922e2d4aa22b749ad` (1,426 sessions, 4,345 items, verified)

## The bar

Plugin analytics, 90 days through 2026-12-27: AppDev Atlas served 3,232 tool
calls with a 28.33% error rate. Two tools accounted for ≈98% of the errors:

- `apple_doc_lookup`: 100% errors, 534 of 534 calls
- `apple_doc_get`: 77.25% errors, 466 calls

## Root cause (proven before the fix)

1. `apple_doc_lookup` is the only live-fetch tool, but the production
   Cloudflare Container was deployed with `enableInternet: false`
   (`deploy/cloudflare/worker.js`, in place since the first hosted deploy).
   Every lookup burned two 15s timeouts and then fell back to the index or
   errored. Apple upstream was healthy throughout (DocC JSON 200 in ~3s from
   a normal network).
2. `apple_doc_get` answered only by exact match against a BFS-crawl index
   capped at 2,500 pages (`src/ingest/docs.ts`). Common symbols
   (swiftui/button, foundation/url) were never crawled, so the tool returned
   `apple_doc_not_found` for documentation that exists.

## The fix (PR #111, commit 5f30203, merged as 2b3e781)

Implemented by the Antigravity seat on M2 (agy 1.6.5, Gemini models) from
ATLAS-FIX-BRIEF.md, verified line-by-line by the directing lane:

- A. `deploy/cloudflare/worker.js`: `enableInternet: true` (+ comment).
- B. `apple_doc_get`: on index miss, live fallback through the existing
  `WWDC_MCP_APPLE_DOCS_JSON_BASE ?? APPLE_DOCS_JSON` seam — fetch (10s ×2),
  convert with the existing `appleDocToPage`, best-effort cache via
  `upsertAppleDoc`. A live 4xx (except 429) still returns the existing
  not_found error; a transport failure returns not_found with an honest
  hint. Tool description updated; `openWorldHint: true`.
- C. `apple_doc_lookup` logic untouched — it heals from the egress change.
- D. README / CHANGELOG / SECURITY updated.

Contract held: exactly 45 read-only tools; no tool name or schema changes.

## Build and regression

- `npm run build` (tsc) clean, rc=0, on M2 — at the fix commit and at the
  merged tree. (VM builds are a dead route: `npm ci` fails in node-gyp for
  better-sqlite3 from VM egress; not used.)
- Hermetic regression, 3/3 PASS, run on M2 against the built fix with an
  upstream double: (1) an unindexed path succeeds via the live fallback;
  (2) a second call succeeds (cache path); (3) a real 404 still returns
  `apple_doc_not_found` (in `structuredContent.error`). The harness lives
  outside the repo per repo rules; no test files were added.

## Unloopr suite — stated plainly

The implementation above was produced by the Antigravity seat from the
written brief. It was **not** routed through the Unloopr suite (Handroll
Rehab / Lego Builder), and this record does not claim the suite gate as the
build route. Per Scott's order of 2026-12-29 07:41 MST, the suite check was
run on the finished result: `unloopr-local-check` (M2,
`~/.local/bin/unloopr-local-check`) over the fix diff
(`5f30203^..5f30203`, 159 lines, `--repo-root` = the M2 clone,
`--language typescript`) returned **0 findings** ("No findings were observed
in this diff"). The checker's own next action — run the build and the
affected customer workflow before claiming the change works — is satisfied
by the build above and the live verification below.

## Corpus rebuild (deploy prerequisite)

The deploy script bakes `.deploy-data/wwdc.db` into the container image, so
deploying required a corpus at least as good as production's
(`bbb9d96bef226301088a6a08c8816acf0894d216d2bf6a29cf5b9f716f2699ef`,
ingested 2026-12-20). That corpus had **no surviving local copy**. Searched
and ruled out by `corpus_versions` stamp: M2 `~/wwdc-release` DB =
`3cb7e817` (2026-10-29; topics 0/1426 — fails the TL-202 topics floor, a
corpus regression); M2 `~/work/wwdc-production-source-20261104` DB =
`b1e4e8be` (2026-10-30); VM copies = `3cb7e817` and `73b19cda` (2026-12-19).

Decision: rebuild the corpus fresh on M2 with the repo's own ingest.
Complete per-source runs, all with 0 errors: wwdc 1,426 sessions,
tutorials 183, pathways 19, HIG 168, Swift Evolution 576, Swift Book 43,
App Store guidelines 25; the docs crawl accumulated 1,759 `apple_docs` rows
across attempts, including one completed 1,400-page crawl at 0 errors.
Embeddings were skipped (`WWDC_SKIP_EMBEDDINGS=1`): embeddings are derived
data — they are not in `CORPUS_CONTENT_TABLES`, are not checked by
verify-corpus, and the server computes them lazily at runtime, which the
egress fix now permits in the container. Eager embedding under the day's
load was the first ingest bottleneck (ONNX-bound, 76 sessions in 10 min).

The final corpus stamp required one completed `--source all` run
(verify-corpus `--require-all` checks the latest stamp's source). Repeated
unscoped all-source runs wedged on never-settling fetches — connections cut
mid-stream under extreme M2 load (load averages peaked above 300; M2 also
rebooted once mid-campaign, ~09:15 MST). The completing run therefore used
run.ts's own documented options to cut fetch exposure — `--year 2026` for
the wwdc stage, `--limit 100` for Swift Evolution,
`WWDC_DOCS_MAX_PAGES=300` — and finished every stage at 0 errors. Because
the corpus version is a content hash, the stamped corpus is byte-identical
in content to the full segmented build: `2ff79fa6…`, 1,426 sessions,
4,345 items. Staged DB file sha256:
`d36afcc8ec6dd8c2dac0418e688a9022a2cde76d23b88269933386ea8a8bc622`.

## Deploy

Directing-lane copy of `scripts/deploy-cloudflare.sh` with one deviation:
the `npm test` / `npm run test:inspector` lines were removed — the suites
were removed 2026-11-08 (TESTS-REMOVED.md) and those scripts do not exist
at this commit. Every other gate kept: clean-tree check, SQLite
online-backup staging, `verify-corpus --require-all`, release.json identity
cross-check, `wrangler deploy` with `DEPLOYED_SHA` / `CORPUS_SHA256` vars,
10-minute healthz parity loop, `verify-public-mcp`.

Result: `[release] LIVE_ACCEPTED sha=2b3e781bc2607a718fe733d3bd7be01d70e34c0b
corpus=2ff79fa6f59574dc922c69372310d73015d8dafef3987cd922e2d4aa22b749ad`
— healthz parity matched inside the cold-start allowance and the script's
own public-MCP verification passed.

## Live verification (independent, post-deploy, from the VM)

- `GET /healthz`: ok, `release.sha` = 2b3e781…, `corpus.verified` = true,
  `ingestSource` = "all", `needsRestart` = false, sessionCount 1426.
- `apple_doc_lookup {swiftui/button}` → **ok, source "live"**: "Button — A
  control that initiates an action." (Before: 100% errors.)
- `apple_doc_get {swiftui/button}` → full Button page (modules, platforms,
  overview, initializers). (Before: not_found.)
- `apple_doc_get {foundation/url}` → full URL page. (Before: not_found.)
- Controls unregressed: `wwdc_search` ("SwiftUI navigation stack") returned
  real WWDC22 sessions; `swift_app_audit` (AVFoundation camera capture)
  returned a real audit with indexed-doc evidence.

## Named follow-up (not claimed here)

Analytics-side confirmation of the error-rate drop waits for the next daily
plugin-analytics refresh; the analytics lane owns that read. The regression
double used in the hermetic harness ran on M2 under /tmp and was terminated
by the M2 reboot; nothing from this lane is left running.
