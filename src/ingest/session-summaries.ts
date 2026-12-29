/**
 * Session Summary Extraction — Task A
 *
 * Generates structured summaries for WWDC sessions that have transcripts but
 * no summary yet. Tries Cloudflare Workers AI first, then OpenRouter :free
 * models, then Anthropic as the paid fallback.
 *
 * Register as: --source session-summaries
 * Default maxSessions=50 to prevent runaway costs.
 */

import type { Database as DatabaseType } from "better-sqlite3";
import { recordIngest } from "../db/queries.js";
import {
  anySummaryProviderConfigured,
  completeSummaryJson,
  parseJsonObject,
} from "./llm-route.js";

const RATE_LIMIT_MS = 500;

interface SessionRow {
  id: string;
  title: string;
  year: number;
  topics: string | null;
  description: string | null;
  transcript_chunk: string;
}

interface SummaryPayload {
  summary: string;
  key_apis: string[];
  key_topics: string[];
  code_patterns: string[];
  difficulty: "beginner" | "intermediate" | "advanced";
}

export async function extractSessionSummaries(
  db: DatabaseType,
  opts: {
    batchSize?: number;
    maxSessions?: number;
    model?: string;
    apiKey?: string;
  } = {},
): Promise<{ processed: number; skipped: number; errors: number }> {
  const {
    batchSize = 10,
    maxSessions: maxSessionsOpt = 50,
    model = "claude-haiku-3-5-20241022",
    apiKey = process.env.ANTHROPIC_API_KEY,
  } = opts;

  const maxSessions = Math.min(Math.max(maxSessionsOpt, 0), 50);

  if (apiKey && !process.env.ANTHROPIC_API_KEY) {
    process.env.ANTHROPIC_API_KEY = apiKey;
  }

  if (!anySummaryProviderConfigured()) {
    // TL-098: a skip is still a run — record it in the ingest_status ledger
    // so wwdc_ingest_status shows the attempt instead of a stale success row.
    // items=0 keeps success=false, so last_success_at is preserved (COALESCE).
    console.warn(
      "[session-summaries] no Workers AI, OpenRouter, or Anthropic credentials set — skipping summary extraction.",
    );
    recordIngest(db, "session-summaries", 0, 0, "skipped: no LLM credentials set");
    return { processed: 0, skipped: 0, errors: 0 };
  }

  const insert = db.prepare(`
    INSERT OR REPLACE INTO session_summaries
      (session_id, summary, key_apis, key_topics, code_patterns, difficulty, model_used)
    VALUES
      (@session_id, @summary, @key_apis, @key_topics, @code_patterns, @difficulty, @model_used)
  `);

  let processed = 0;
  let skipped = 0;
  let errors = 0;

  // Process in batches up to maxSessions total
  const limit = Math.min(batchSize, maxSessions);
  let offset = 0;

  while (processed + skipped < maxSessions) {
    const remaining = maxSessions - (processed + skipped + errors);
    if (remaining <= 0) break;

    const batchLimit = Math.min(limit, remaining);

    const rows = db.prepare(`
      SELECT s.id, s.title, s.year, s.topics, s.description,
             SUBSTR(s.transcript, 1, 8000) AS transcript_chunk
      FROM sessions s
      LEFT JOIN session_summaries ss ON ss.session_id = s.id
      WHERE LENGTH(COALESCE(s.transcript, '')) > 500
        AND ss.session_id IS NULL
      ORDER BY s.year DESC, s.session_number ASC
      LIMIT ? OFFSET ?
    `).all(batchLimit, offset) as SessionRow[];

    if (rows.length === 0) break;

    for (const session of rows) {
      try {
        const routed = await callSummaryModel(session, model);
        if (!routed) {
          skipped++;
          continue;
        }

        insert.run({
          session_id: session.id,
          summary: routed.payload.summary,
          key_apis: JSON.stringify(routed.payload.key_apis ?? []),
          key_topics: JSON.stringify(routed.payload.key_topics ?? []),
          code_patterns: JSON.stringify(routed.payload.code_patterns ?? []),
          difficulty: routed.payload.difficulty ?? "intermediate",
          model_used: routed.model,
        });
        processed++;
        console.log(`  [session-summaries] summarized: ${session.id} (${session.year} — ${session.title})`);
      } catch (err) {
        console.error(`  [session-summaries] error for ${session.id}:`, err instanceof Error ? err.message : err);
        errors++;
      }

      // Rate limit between requests
      await sleep(RATE_LIMIT_MS);
    }

    offset += rows.length;
    if (rows.length < batchLimit) break; // no more rows
  }

  recordIngest(db, "session-summaries", processed, errors, `skipped=${skipped}`);
  return { processed, skipped, errors };
}

export function buildSummaryPrompt(session: SessionRow): string {
  const topicsStr = session.topics
    ? (() => { try { return (JSON.parse(session.topics!) as string[]).join(", "); } catch { return session.topics!; } })()
    : "Unknown";

  return `Analyze this WWDC ${session.year} session titled "${session.title}".

Topics: ${topicsStr}
Description: ${session.description ?? ""}

Transcript excerpt:
${session.transcript_chunk}

Return JSON only (no markdown):
{
  "summary": "2-3 sentence summary of what this session covers and who should watch it",
  "key_apis": ["APIName1", "APIName2"],
  "key_topics": ["topic1", "topic2"],
  "code_patterns": ["pattern description 1"],
  "difficulty": "beginner|intermediate|advanced"
}`;
}

async function callSummaryModel(
  session: SessionRow,
  anthropicModel: string,
): Promise<{ payload: SummaryPayload; model: string } | null> {
  const routed = await completeSummaryJson(buildSummaryPrompt(session), {
    anthropicModel,
  });
  const parsed = parseJsonObject(routed.text) as unknown as SummaryPayload;
  if (!parsed?.summary) return null;
  return { payload: parsed, model: routed.model };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
