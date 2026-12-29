/**
 * Stubbed failover tests for session-summary LLM routing.
 * Run: npx tsx --test tests/session-summaries-failover.test.ts
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
  completeSummaryJson,
  parseJsonObject,
  stripJsonFences,
  type HttpPost,
} from "../src/ingest/llm-route.ts";

const SUMMARY = {
  summary: "A short overview.",
  key_apis: ["SwiftUI"],
  key_topics: ["UI"],
  code_patterns: ["observable"],
  difficulty: "beginner",
};

function jsonResponse(payload: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  };
}

function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void>) {
  const previous: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(vars)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return fn().finally(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

test("Workers AI success skips OpenRouter and Anthropic", async () => {
  await withEnv(
    {
      CLOUDFLARE_API_TOKEN: "cf-secret-token-value",
      CLOUDFLARE_ACCOUNT_ID: "acct-123",
      OPENROUTER_API_KEY: "or-secret-key-value",
      ANTHROPIC_API_KEY: "anthropic-secret-key-value",
    },
    async () => {
      const calls: string[] = [];
      const httpPost: HttpPost = async (url) => {
        calls.push(url);
        assert.equal(url.includes("cf-secret-token-value"), false);
        return jsonResponse({ success: true, result: { response: JSON.stringify(SUMMARY) } });
      };
      const routed = await completeSummaryJson("summarize", { httpPost });
      assert.equal(routed.provider, "workers-ai");
      assert.equal(routed.model, "@cf/openai/gpt-oss-20b");
      assert.deepEqual(calls, [
        "https://api.cloudflare.com/client/v4/accounts/acct-123/ai/run/@cf/openai/gpt-oss-20b",
      ]);
    },
  );
});

test("falls through Workers models to OpenRouter free then Anthropic", async () => {
  await withEnv(
    {
      CLOUDFLARE_API_TOKEN: "cf-secret-token-value",
      CLOUDFLARE_ACCOUNT_ID: "acct-123",
      OPENROUTER_API_KEY: "or-secret-key-value",
      ANTHROPIC_API_KEY: "anthropic-secret-key-value",
    },
    async () => {
      const calls: string[] = [];
      const httpPost: HttpPost = async (url, init) => {
        calls.push(url);
        if (url.includes("api.cloudflare.com")) {
          return jsonResponse({ success: false }, 503);
        }
        if (url.includes("openrouter.ai")) {
          const body = JSON.parse(init.body) as { model: string };
          assert.match(body.model, /:free$/);
          return jsonResponse({ choices: [{ message: { content: "not-json" } }] });
        }
        if (url.includes("anthropic.com")) {
          return jsonResponse({ content: [{ text: JSON.stringify(SUMMARY) }] });
        }
        throw new Error(url);
      };
      const routed = await completeSummaryJson("summarize", { httpPost });
      assert.equal(routed.provider, "anthropic");
      assert.equal(routed.model, "claude-haiku-3-5-20241022");
      assert.equal(calls.some((url) => url.includes("openrouter.ai")), true);
    },
  );
});

test("strips JSON fences and retries invalid JSON once", async () => {
  await withEnv(
    {
      CLOUDFLARE_API_TOKEN: "cf-secret-token-value",
      CLOUDFLARE_ACCOUNT_ID: "acct-123",
      OPENROUTER_API_KEY: undefined,
      ANTHROPIC_API_KEY: undefined,
    },
    async () => {
      let gptOssCalls = 0;
      const httpPost: HttpPost = async (url) => {
        if (url.includes("gpt-oss-20b")) {
          gptOssCalls += 1;
          if (gptOssCalls === 1) {
            return jsonResponse({ success: true, result: { response: "not-json" } });
          }
          return jsonResponse({
            success: true,
            result: { response: "```json\n" + JSON.stringify(SUMMARY) + "\n```" },
          });
        }
        throw new Error(`unexpected ${url}`);
      };
      const routed = await completeSummaryJson("summarize", { httpPost });
      assert.equal(gptOssCalls, 2);
      assert.equal(parseJsonObject(routed.text).summary, SUMMARY.summary);
      assert.equal(stripJsonFences("```json\n{}\n```"), "{}");
    },
  );
});

test("does not log provider secrets", async () => {
  await withEnv(
    {
      CLOUDFLARE_API_TOKEN: "cf-secret-token-value",
      CLOUDFLARE_ACCOUNT_ID: "acct-123",
      OPENROUTER_API_KEY: undefined,
      ANTHROPIC_API_KEY: undefined,
    },
    async () => {
      const warnings: string[] = [];
      const original = console.warn;
      console.warn = (...args: unknown[]) => {
        warnings.push(args.map(String).join(" "));
      };
      try {
        const httpPost: HttpPost = async () => {
          throw new Error("boom cf-secret-token-value");
        };
        await assert.rejects(() => completeSummaryJson("summarize", { httpPost }));
        const joined = warnings.join("\n");
        assert.equal(joined.includes("cf-secret-token-value"), false);
      } finally {
        console.warn = original;
      }
    },
  );
});
