# ATLAS-FIX BRIEF — apple_doc_lookup + apple_doc_get production failures (2026-12-29)

You are the implementing seat. Work ONLY in this repo on branch
`fix/atlas-doc-tools-20261229`. Read AGENTS.md first and follow it.
Do not change the MCP surface (exactly 45 read-only tools), tool names,
or input schemas. Do not add secrets. Keep changes surgical.

## Evidence (verified live against production, 2026-12-29)

OpenAI plugin analytics, AppDev Atlas, last 90 days through 2026-12-27:
tool error rate 28.33% on 3,232 calls. apple_doc_lookup 100% errors
(534 calls), apple_doc_get 77.25% errors (466 calls) — ≈98% of all
failures. Healthy controls on the same server: wwdc_search 0%-class,
appstore_guideline_get 1.8%, swift_app_audit 1.7%.

Live reproduction against https://wwdc-mcp.smatdesigns.com/mcp
(deployed SHA 7c8b5df, the base of this branch):

- `apple_doc_lookup {path:"swiftui/button"}` → 34.2s, isError,
  upstream_failure (no indexed copy).
- `apple_doc_lookup {path:"swiftui/view"}` → 35.9s, ok ONLY via the
  TL-211 indexed fallback: source=indexed, upstream_cause=upstream_timeout,
  attempts=2 (2 × 15s timeouts burned first).
- `apple_doc_get {path:"swiftui/button"}` → isError not_found.
  `apple_doc_get {path:"foundation/url"}` → isError not_found.
  `apple_doc_get` for swiftui/view, swift/array, uikit/uiview → ok.
- Control: from an ordinary network, `GET
  https://developer.apple.com/tutorials/data/documentation/swiftui/button.json`
  and `.../foundation/url.json` both return HTTP 200 in ~3s. The docs
  exist upstream. wwdc_search on production works (336 hits).

## Root cause (proven, do not re-litigate)

1. `deploy/cloudflare/worker.js` starts the production container with
   `enableInternet: false` (since the first hosted deploy, ed1c605).
   The container therefore has NO outbound internet. apple_doc_lookup
   is the only runtime tool that fetches live (src/tools/index.ts,
   httpGet to developer.apple.com) — from production it can never
   succeed; every call burns 2×15s timeouts, then TL-211 falls back to
   the index or errors. That is the lookup failure mechanism.
2. `apple_doc_get` is exact-match only against a BFS-crawled index
   capped at 2,500 pages (src/ingest/docs.ts, WWDC_DOCS_MAX_PAGES
   default 2500). Extremely common symbols (swiftui/button,
   foundation/url) were never crawled, so get returns not_found for
   valid Apple docs. That is the get failure mechanism.

## Required changes

### A. deploy/cloudflare/worker.js
- Change `enableInternet: false` → `enableInternet: true` in the
  container start options. Add a short comment: the read-only doc
  tools fetch public Apple DocC JSON at runtime; the container holds
  no secrets and serves public read-only traffic only.

### B. src/tools/index.ts — apple_doc_get live fallback on index miss
- On an index miss (getAppleDoc returns null), BEFORE returning
  not_found, fetch the DocC JSON live for the normalized path, using
  the same base-URL test seam as apple_doc_lookup
  (`process.env.WWDC_MCP_APPLE_DOCS_JSON_BASE ?? APPLE_DOCS_JSON`) and
  httpGet with a bounded budget: timeout 10_000, retries 1.
- On a live 2xx with metadata: convert the node with the existing
  `appleDocToPage` (src/ingest/docs.ts) and return it through the same
  success path/shape as an indexed hit (respect include_raw and
  body_chars). Best-effort cache it with the existing upsertAppleDoc
  inside try/catch so a cache failure never fails the call.
- On live 4xx: return the existing apple_doc_not_found error (the doc
  genuinely does not exist).
- On transport failure/timeout/5xx after retries: return the existing
  not_found error but with a hint noting the index miss AND that the
  live check could not be completed — do not invent a new error code.
- Update the tool description to state: local index first, live Apple
  fetch on an index miss. Set annotations.openWorldHint to true for
  apple_doc_get.
- Import what you need (appleDocToPage, upsertAppleDoc, APPLE_DOCS_JSON)
  following the file's existing import patterns; reuse, don't reinvent.

### C. src/tools/index.ts — apple_doc_lookup: keep behavior, keep TL-211
- Do NOT restructure apple_doc_lookup. With internet restored (A) its
  live fetch should succeed; the TL-211 classification + indexed
  fallback stays as the safety net. No change expected here unless
  the build forces one — if you change anything, say why in your
  summary.

### D. Consistency updates (per AGENTS.md change rules)
- README tool catalog line for apple_doc_get: note the live fallback.
- CHANGELOG: add an entry (match the file's existing style) describing
  the fix: container internet restored for doc tools; apple_doc_get
  live fallback on index miss.
- SECURITY.md: if it states the hosted container has no outbound
  internet (check), correct that statement to match (A) — public
  Apple documentation fetches only, no secrets in the container.
- Check src/security/manifest.ts expectations for apple_doc_get's
  annotations; update if it pins openWorldHint.

### E. Test seam (regression is run by the directing lane, not you)
- The directing lane will prove this fix with a hermetic regression in
  the TL-211 style (upstream double + seeded temp DB). For that to
  work, apple_doc_get's live fallback MUST honor the same
  WWDC_MCP_APPLE_DOCS_JSON_BASE seam as apple_doc_lookup (already
  required in B). Do not add test files to this repo (its suites were
  removed 2026-11-08, TESTS-REMOVED.md).

## Verify before you commit
- `npm ci` if node_modules is absent, then `npm run build` must pass
  clean (tsc).
- Run your regression test and report its output verbatim in your
  final summary.
- `git diff --stat` must show only the intended files.

## Commit + push
- Commit on this branch with a clear message, e.g.
  `fix(apple-doc): restore container egress + live fallback for apple_doc_get (Atlas analytics 2026-12-29)`
- Push the branch to origin.
- Final summary: files changed, build result, regression output,
  anything you had to deviate from in this brief and why.
