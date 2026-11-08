# WWDC Developer Intelligence MCP — Operational Verification & Agent Runbook

> **OPERATIONAL DIRECTIVE**: This MCP is designed for autonomous AI agents, not human browser forms or mock unit tests.
> **DO NOT CREATE MOCK/PASS-FAIL TESTS**: Pass/fail unit tests do not test whether live systems work. They test whether mocks match synthetic assumptions.
> **REAL TESTING IS REPORT GENERATION**: True verification requires directly dogfooding the live endpoint with realistic parameters, handling typos/variations, and inspecting the returned evidence and cryptographic signatures.

---

## 1. System Overview & Capabilities
Full-text and semantic search over 7,236 Apple developer sessions, HIG, tutorials, and Swift Evolution proposals.

- **Live Endpoint**: `https://wwdc-mcp.smatdesigns.com/mcp`
- **Authentication**: `Public or Operator Token`

---

## 2. Authentic Agent Dogfooding Runbook

### How Real Agents Must Dogfood & Verify WWDC MCP:
1. **Full-Text Retrieval across Developer Corpus**:
   - Query `wwdc_search` with real engineering prompts (e.g. `"Migrating to Swift 6 concurrency"`, `"visionOS spatial computing"`, `"Apple Intelligence"`).
   - Ensure `Accept: application/json, text/event-stream` is sent.
2. **Corpus Health Verification**:
   - Call `wwdc_index_counts` to confirm that all 7,236 developer assets (sessions, transcripts, HIG entries, and evolution docs) are queryable in SQLite FTS.
3. **Handling Natural Queries**:
   - Agents asking natural language questions must receive ranked session IDs, timestamps, and actionable migration code snippets, not generic error messages.


---

## 3. Live Execution Verification Command
To verify that this MCP is healthy and serving real reports, execute the following command:

```bash
curl -s -X POST https://wwdc-mcp.smatdesigns.com/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc": "2.0", "id": "search", "method": "tools/call", "params": {"name": "wwdc_search", "arguments": {"query": "Migrating to Swift 6 concurrency", "limit": 2, "format": "json"}}}'
```

---

## 4. Expected Report Output & Success Criteria
A successful operational run produces:
1. Valid JSON-RPC 2.0 response with `result.content` and structured data.
2. Real data observations (e.g. order records, health gates, session hits, or recovery ranges).
3. Cryptographic attestation metadata (`_meta` or Ed25519 signature) confirming server provenance.
