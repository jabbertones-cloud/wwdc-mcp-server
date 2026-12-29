/**
 * Canonical MCP tool registrations.
 *
 * The public surface is intentionally tested as an exact 45-tool read-only
 * contract. Do not maintain a partial tool list in this source header; use
 * tools/list at runtime and wwdc_security_manifest for the canonical names,
 * trust posture, and manifest hash.
 */

import { z } from "zod";
import { aiScentHandoffForAudit, renderAiScentHandoff } from "../aiscent-handoff.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Database as DatabaseType } from "better-sqlite3";
import type { SearchHit } from "../types.js";
import {
  getSession,
  listSessionsByYear,
  listYears,
  listTopics,
  listPathways,
  getPathway,
  getTutorial,
  listSampleCodeForSession,
  searchSessionsFts,
  searchTutorialsFts,
  searchHigFts,
  searchEvolutionFts,
  searchAppleDocsFts,
  getEvolution,
  getAppleDoc,
  upsertAppleDoc,
  listIngestStatus,
  latestStateTimestamp,
  corpusCounts,
  isCorpusEmpty,
  listSessionsAddedSince,
  searchSwiftBookFts,
  getSwiftBookChapter,
  searchAppStoreGuidelinesFts,
  getAppStoreGuideline,
  findApiIntroduction,
  getSessionsByYearAndTopic,
  findRelatedSessions,
  listHigEntries,
  filterEvolutionProposals,
  getSessionTranscriptChunk,
  getTopicsByYear,
  listSampleCode,
  listSessionsByYearFull,
  findSessionsBySpeaker,
  searchTranscripts,
  listDocsByFramework,
  getAppStoreGuidelineById,
  getApiDeprecation,
  getApiAvailability,
  searchReleaseNotes,
  findApiReplacement,
  searchAll,
  findSessionsForApi,
  searchSwiftForums,
  searchAppleDevForums,
  getSessionSummary,
  getCrossReferences,
  getIndexCounts,
} from "../db/queries.js";
import { httpGet, HttpError, type HttpAttemptInfo } from "../services/http.js";
import { appleDocToPage } from "../ingest/docs.js";
import { APPLE_DOCS_BASE, APPLE_DOCS_JSON } from "../constants.js";
import { formatResponse, truncate, toolError, sanitizeEcho, toolSuccess } from "../services/format.js";
import { semanticSearch, checkEmbeddings, checkEmbeddingsState, countEmbeddings, type EmbeddingsState } from "../services/embeddings.js";
import { getLatestCorpusVersion } from "../db/corpus.js";
import { DB_PATH, DEFAULT_LIMIT, MAX_LIMIT, MAX_QUERY_CHARS, MAX_QUERY_TOKENS } from "../constants.js";
import { getSecurityManifest, scanUntrustedText } from "../security/manifest.js";

// TL-209: decisive budget for the embeddings verdict when the index
// carries embeddings — a local model load from a warm disk cache takes
// seconds, so 90s (the TL-092 warm-leg polling horizon) separates
// "still loading" from a terminal state with a wide margin, while
// staying bounded per the TL-005 contract.
// TL-213: capped at 45s (was 90s). A 90s decisive wait exceeds the MCP
// SDK's 60s default client timeout, so a real client would time out
// before the tool answers — the TL-157 defect shape (a product bound
// larger than the clients that exercise it). 45s stays under the 60s
// client default and under the TestLabs probe's wwdc_search trial
// budget (50s, pinned by regressions/probe-wwdc-search-budgets.mjs);
// if the budget expires with init still in flight, the state stays
// honestly "loading" and FTS order stands for that call.
const EMBEDDINGS_READY_BUDGET_MS = 45_000;
const formatArg = z.enum(["markdown", "json"]).default("markdown").describe("Response format");
const limitArg = z.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT);
const offsetArg = z.number().int().min(0).default(0);
const detailArg = z.enum(["compact", "standard", "detailed"]).default("standard").describe("How much judgment and context to include.");
const platformArg = z.enum(["iOS", "iPadOS", "macOS", "watchOS", "tvOS", "visionOS"]);
const swiftAuditFocusArg = z.enum([
  "general",
  "performance",
  "navigation",
  "state",
  "concurrency",
  "data",
  "testing",
  "app-store",
  "accessibility",
  "visionos",
  "macos",
  "localization",
]).default("general");

/** Build a safe FTS5 query: preserve explicit phrases and quote unquoted tokens (implicit AND).
 * For a single camelCase symbol, also search its expanded words without changing
 * multi-term FTS grammar. Duplicate tokens are dropped (ANDing a token with
 * itself is a no-op) and the distinct-token count is capped, so repeated-token
 * queries cannot make FTS5 churn through thousands of identical terms. */
export function ftsQuote(q: string): string {
  const parts = q.match(/"[^"]*"|\S+/g) ?? [];
  const quoted = (value: string) => `"${value.replace(/"/g, '""')}"`;
  if (parts.length === 1 && !(parts[0].startsWith('"') && parts[0].endsWith('"'))) {
    const original = parts[0];
    const expanded = original.replace(/([a-z])([A-Z])/g, "$1 $2");
    const words = expanded.match(/[A-Za-z0-9_@.#+]+/g) ?? [];
    if (words.length > 1) return `(${quoted(original)} OR (${words.map(quoted).join(" ")}))`;
    return words.length === 1 ? quoted(original) : "";
  }
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const part of parts) {
    const words = part.startsWith('"') && part.endsWith('"')
      ? [part]
      : (part.match(/[A-Za-z0-9_@.#+]+/g) ?? []).map(quoted);
    for (const token of words) {
      const key = token.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      tokens.push(token);
      if (tokens.length >= MAX_QUERY_TOKENS) return tokens.join(" ");
    }
  }
  return tokens.join(" ");
}

/** How ftsQuote narrows a raw query before execution: the raw searchable-
 * token count vs what survives case-insensitive dedupe and the
 * MAX_QUERY_TOKENS cap. wwdc_search echoes the raw query in its response;
 * when the executed query differs, the handler discloses it from this. */
export function describeQueryNormalization(q: string): {
  rawTokens: number;
  executedTokens: number;
  deduped: number;
  capped: boolean;
} {
  const parts = q.match(/"[^"]*"|\S+/g) ?? [];
  if (parts.length <= 1) {
    return { rawTokens: parts.length, executedTokens: parts.length, deduped: 0, capped: false };
  }
  const seen = new Set<string>();
  let raw = 0;
  for (const part of parts) {
    const words = part.startsWith('"') && part.endsWith('"')
      ? [part]
      : part.match(/[A-Za-z0-9_@.#+]+/g) ?? [];
    for (const word of words) {
      raw++;
      seen.add(word.toLowerCase());
    }
  }
  const unique = seen.size;
  return {
    rawTokens: raw,
    executedTokens: Math.min(unique, MAX_QUERY_TOKENS),
    deduped: raw - unique,
    capped: unique > MAX_QUERY_TOKENS,
  };
}

/** Accent-fold a term for comparison: "modèles" (French spelling of
 * models, with a grave accent) should compare against the corpus term
 * "models" at distance 1, not 2 — an accent is a spelling variant, not a
 * different word. Folding is comparison-only; proposals always use the
 * corpus's own display form. */
function foldTerm(s: string): string {
  return s.normalize("NFD").replace(/\p{M}/gu, "");
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > 2) return 3; // corrections allow distance <= 2 only
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const curr = [i];
    for (let j = 1; j <= n; j++) {
      curr[j] = Math.min(
        prev[j] + 1,
        curr[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    prev = curr;
  }
  return prev[n];
}

/** Did-you-mean for searches that match nothing even after the any-term
 * fallback (e.g. "SwftUI navigaton" — both terms misspelled). The
 * vocabulary is session titles + topics: the text a user is most likely
 * echoing. Corrections are PROPOSED, never executed — silently running a
 * guess would hide the miss behind plausible-looking results.
 * A term with no plausible correction no longer vetoes the whole
 * suggestion (TestLabs Job 6, GAP-02): it is carried verbatim into the
 * suggested query and named in `unmatched_terms`, so the proposal shows
 * exactly what could not be matched instead of dead-ending. Returns null
 * when the query contains quoted phrases, or when NO term corrects
 * (better silence than a fabricated guess). */
export function suggestQueryCorrection(
  db: DatabaseType,
  rawQuery: string,
): { suggested_query: string; corrections: Array<{ from: string; to: string }>; unmatched_terms?: string[] } | null {
  if (rawQuery.includes('"')) return null;
  const terms = rawQuery.split(/\s+/).filter(Boolean);
  if (terms.length === 0) return null;

  // Vocabulary: lowercase token -> { count, display (most frequent casing) }.
  const vocab = new Map<string, { count: number; forms: Map<string, number> }>();
  const addText = (text: string) => {
    for (const word of text.match(/[A-Za-z][A-Za-z0-9_@.#+]*/g) ?? []) {
      if (word.length < 3) continue;
      const key = word.toLowerCase();
      const entry = vocab.get(key) ?? { count: 0, forms: new Map<string, number>() };
      entry.count++;
      entry.forms.set(word, (entry.forms.get(word) ?? 0) + 1);
      vocab.set(key, entry);
    }
  };
  const rows = db.prepare(`SELECT title, topics FROM sessions`).all() as Array<{ title: string; topics: string | null }>;
  for (const row of rows) {
    addText(row.title ?? "");
    if (row.topics) {
      try {
        for (const topic of JSON.parse(row.topics) as string[]) addText(topic);
      } catch { /* malformed topics JSON: title vocabulary still applies */ }
    }
  }
  if (vocab.size === 0) return null;

  const display = (key: string): string => {
    const entry = vocab.get(key)!;
    return [...entry.forms.entries()].sort((a, b) => b[1] - a[1])[0][0];
  };
  // Accent-folded view of the vocabulary (folded form -> corpus key), so a
  // term that differs from a corpus term only by accents still matches it.
  const foldedVocab = new Map<string, string>();
  for (const k of vocab.keys()) {
    const f = foldTerm(k);
    if (!foldedVocab.has(f)) foldedVocab.set(f, k);
  }

  const corrections: Array<{ from: string; to: string }> = [];
  const unmatched: string[] = [];
  const suggested: string[] = [];
  for (const term of terms) {
    const key = term.toLowerCase();
    if (vocab.has(key)) {
      suggested.push(term);
      continue;
    }
    const foldedKey = foldTerm(key);
    const foldedHit = foldedVocab.get(foldedKey);
    if (foldedHit) {
      corrections.push({ from: term, to: display(foldedHit) });
      suggested.push(display(foldedHit));
      continue;
    }
    const maxDist = term.length >= 8 ? 2 : 1;
    let best: { key: string; dist: number; count: number } | null = null;
    for (const [candidate, entry] of vocab) {
      const foldedCandidate = foldTerm(candidate);
      if (Math.abs(foldedCandidate.length - foldedKey.length) > maxDist) continue;
      const dist = levenshtein(foldedKey, foldedCandidate);
      if (dist > maxDist) continue;
      if (!best || dist < best.dist || (dist === best.dist && entry.count > best.count)) {
        best = { key: candidate, dist, count: entry.count };
      }
    }
    if (!best) {
      // Uncorrectable term: carry it verbatim and name it as unmatched —
      // never invent a correction for it, and never let it veto the
      // corrections that do exist.
      unmatched.push(term);
      suggested.push(term);
      continue;
    }
    corrections.push({ from: term, to: display(best.key) });
    suggested.push(display(best.key));
  }
  if (corrections.length === 0) return null;
  return {
    suggested_query: suggested.join(" "),
    corrections,
    ...(unmatched.length ? { unmatched_terms: unmatched } : {}),
  };
}

/** Any-term (OR) variant of ftsQuote, used only as a labeled fallback when
 * the strict all-terms search returns nothing — e.g. one misspelled token
 * ("SwiftUI navigaton") otherwise dead-ends at zero hits even though the
 * remaining terms match. Same quoting/dedupe/cap rules as ftsQuote; explicit
 * phrases stay single operands. Returns "" when nothing is searchable. */
export function ftsQuoteOr(q: string): string {
  const parts = q.match(/"[^"]*"|\S+/g) ?? [];
  if (parts.length <= 1) return ftsQuote(q);
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const part of parts) {
    const words = part.startsWith('"') && part.endsWith('"')
      ? [part]
      : (part.match(/[A-Za-z0-9_@.#+]+/g) ?? []).map((w) => `"${w.replace(/"/g, '""')}"`);
    for (const token of words) {
      const key = token.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      tokens.push(token);
      if (tokens.length >= MAX_QUERY_TOKENS) return tokens.join(" OR ");
    }
  }
  return tokens.join(" OR ");
}

const queryArg = z.string().min(1).max(MAX_QUERY_CHARS).describe("Search query; supports multi-word phrases.");

function documentationPathFromInput(input: string): { clean?: string; error?: string } {
  const trimmed = input.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return { error: "Invalid Apple documentation URL." };
    }
    if (parsed.protocol !== "https:" || parsed.hostname !== "developer.apple.com") {
      return { error: "Only https://developer.apple.com/documentation/... URLs are supported." };
    }
    const match = parsed.pathname.match(/^\/documentation\/(.+)$/);
    if (!match) {
      return { error: "Apple documentation URL must start with /documentation/." };
    }
    return { clean: normalizeDocumentationPath(match[1]!) };
  }
  return { clean: normalizeDocumentationPath(trimmed) };
}

function normalizeDocumentationPath(input: string): string {
  return input
    .replace(/^\/+/, "")
    .replace(/^documentation\//, "")
    .replace(/\/+$/, "")
    .split("/")
    .map((part) => encodeURIComponent(decodeURIComponent(part)))
    .join("/");
}

function deepLinkUrl(baseUrl: string, seconds: number): string {
  const url = new URL(baseUrl);
  url.searchParams.set("time", String(seconds));
  return url.toString();
}

type SearchHitWithJudgment = {
  id: string;
  kind: string;
  title: string;
  url: string;
  snippet?: string;
  score?: number;
  year?: number;
  topics?: string[];
  platforms?: string[];
  judgment?: {
    relevance_band: "high" | "medium" | "low";
    reasons: string[];
    caveats: string[];
    suggested_next_tools: string[];
  };
};

const APPLE_PLATFORM_TERMS = ["ios", "macos", "watchos", "tvos", "visionos", "ipados"];
const APPLE_FRAMEWORK_TERMS = [
  "swiftui", "swiftdata", "observation", "storekit", "gamekit", "appkit", "uikit",
  "instruments", "foundation models", "foundationmodels", "core data", "coredata",
  "metal", "realitykit", "cloudkit", "widgetkit", "screencapturekit", "screen capture kit",
  "nspasteboard", "pasteboard", "nsstatusitem", "status item", "nswindow", "nsscreen",
  "app intents", "appintents", "avfoundation", "photos", "photosui", "fileprovider",
  "file provider", "uniform type identifiers", "uniformtypeidentifiers", "quicklook", "quick look",
  "app store connect", "app store review", "localized screenshots", "localization",
  "simctl", "xcrun", "xcodebuild", "xcode", "app store connect api", "appstoreconnectapi",
];

type AppleDocHint = {
  id: string;
  title: string;
  path: string;
  url: string;
  reason: string;
  terms: string[];
};

const APPLE_DOC_HINTS: AppleDocHint[] = [
  docHint("navigationstack", "NavigationStack", "swiftui/navigationstack", ["navigationstack", "navigation stack"]),
  docHint("textfield", "TextField", "swiftui/textfield", ["textfield", "text field"]),
  docHint("focusstate", "FocusState", "swiftui/focusstate", ["focusstate", "focus state", "textfield", "text field", "dismiss keyboard", "keyboard dismiss"]),
  docHint("scrolldismisseskeyboard", "scrollDismissesKeyboard(_:)", "swiftui/view/scrolldismisseskeyboard%28_%3A%29", ["scrolldismisseskeyboard", "keyboard dismiss", "dismiss keyboard", "scrollview keyboard"]),
  docHint("screencapturekit", "ScreenCaptureKit", "screencapturekit", ["screencapturekit", "screen capture", "screenshot", "display capture", "window capture"]),
  docHint("nspasteboard", "NSPasteboard", "appkit/nspasteboard", ["nspasteboard", "pasteboard", "clipboard", "copy", "paste"]),
  docHint("nsstatusitem", "NSStatusItem", "appkit/nsstatusitem", ["nsstatusitem", "status item", "menu bar", "menubar"]),
  docHint("nswindow", "NSWindow", "appkit/nswindow", ["nswindow", "window", "window switcher", "app switcher"]),
  docHint("nsscreen", "NSScreen", "appkit/nsscreen", ["nsscreen", "display", "monitor", "external monitor", "screen"]),
  docHint("appintents", "App Intents", "appintents", ["app intents", "appintents", "intent"]),
  docHint("avkit", "AVKit", "avkit", ["avkit", "hls", "video playback", "player", "avplayer"]),
  docHint("authenticationservices", "AuthenticationServices", "authenticationservices", ["authenticationservices", "sign in", "magic link", "authentication", "auth"]),
  docHint("associated-domains", "Associated Domains Entitlement", "bundleresources/entitlements/com.apple.developer.associated-domains", ["associated domains", "universal links", "applinks", "deep link"]),
  docHint("keychain-services", "Keychain Services", "security/keychain_services", ["keychain", "token", "session token", "credential"]),
  docHint("safariservices", "SafariServices", "safariservices", ["safariservices", "sfsafariviewcontroller", "web purchase", "external purchase", "upgrade"]),
  docHint("gamekit", "GameKit", "gamekit", ["gamekit", "leaderboard", "multiplayer", "turn based", "match"]),
  docHint("storekit", "StoreKit", "storekit", ["storekit", "in-app purchase", "iap", "paywall", "transaction"]),
  docHint("storekit-subscriptions", "Auto-renewable subscriptions", "storekit/auto-renewable_subscriptions", ["subscription", "subscriptions", "auto-renewable", "paywall", "storekit"]),
  docHint("avfoundation", "AVFoundation", "avfoundation", ["avfoundation", "camera", "camera capture", "audio", "capture session"]),
  docHint("photos", "Photos", "photos", ["photos", "photo library", "library", "save photo", "asset"]),
  docHint("photosui", "PhotosUI", "photosui", ["photosui", "photo picker", "photos picker"]),
  docHint("uniformtypeidentifiers", "Uniform Type Identifiers", "uniformtypeidentifiers", ["uniform type identifiers", "uniformtypeidentifiers", "uti", "file type"]),
  docHint("quicklook", "Quick Look", "quicklook", ["quicklook", "quick look", "preview", "file preview"]),
  docHint("fileprovider", "File Provider", "fileprovider", ["fileprovider", "file provider", "file browser", "finder"]),
  docHint("nsopenpanel", "NSOpenPanel", "appkit/nsopenpanel", ["nsopenpanel", "open panel", "file picker", "choose file"]),
  docHint("navigation-split-view", "NavigationSplitView", "swiftui/navigationsplitview", ["navigationsplitview", "navigation split view", "sidebar", "file browser"]),
  docHint("windowgroup", "WindowGroup", "swiftui/windowgroup", ["windowgroup", "window group", "multiple windows"]),
  docHint("commands", "Commands", "swiftui/commands", ["commands", "keyboard shortcuts", "menu commands"]),
  docHint("fileimporter", "fileImporter", "swiftui/view/fileimporter(ispresented:allowedcontenttypes:allowsmultipleselection:oncompletion:)", ["fileimporter", "file importer", "import file"]),
  docHint("fileexporter", "fileExporter", "swiftui/view/fileexporter(ispresented:document:contenttype:defaultfilename:oncompletion:)", ["fileexporter", "file exporter", "export file"]),
  docHint("sharelink", "ShareLink", "swiftui/sharelink", ["sharelink", "share", "export"]),
  docHint("appstoreconnectapi", "App Store Connect API", "appstoreconnectapi", ["app store connect api", "appstoreconnectapi", "asc api", "screenshot upload", "build upload", "webhook notification", "testflight api"]),
];

function docHint(id: string, title: string, path: string, terms: string[]): AppleDocHint {
  return {
    id,
    title,
    path,
    url: `${APPLE_DOCS_BASE}/${path}`,
    reason: `Matched audit terms: ${terms.slice(0, 4).join(", ")}`,
    terms,
  };
}

const SWIFT_AUDIT_FOCUS_TERMS: Record<z.infer<typeof swiftAuditFocusArg>, {
  session: string[];
  hig: string[];
  evolution: string[];
  validation: string[];
}> = {
  general: {
    session: ["SwiftUI", "Swift", "What's new in SwiftUI"],
    hig: ["navigation", "buttons", "accessibility"],
    evolution: ["Swift 6", "concurrency"],
    validation: ["Build with SwiftPM or xcodebuild", "Run focused tests before full suite", "Check platform-specific HIG guidance"],
  },
  performance: {
    session: ["SwiftUI performance", "Instruments", "hangs"],
    hig: ["feedback", "loading", "progress indicators"],
    evolution: ["concurrency", "Sendable"],
    validation: ["Profile same interaction before and after", "Check body work, identity churn, layout thrash", "Add bounded OSLog telemetry around slow paths"],
  },
  navigation: {
    session: ["SwiftUI navigation", "NavigationStack", "navigation"],
    hig: ["navigation", "sidebars", "tab bars"],
    evolution: ["observation"],
    validation: ["Verify route state ownership", "Test deep links and back-stack restoration", "Check HIG platform differences"],
  },
  state: {
    session: ["Observation", "SwiftUI state", "SwiftData"],
    hig: ["editing", "forms", "controls"],
    evolution: ["observation", "macros"],
    validation: ["Narrow state ownership", "Avoid broad invalidation from shared models", "Test async loading and error states"],
  },
  concurrency: {
    session: ["Swift concurrency", "actors", "async await"],
    hig: ["progress indicators", "feedback"],
    evolution: ["concurrency", "actors", "Sendable"],
    validation: ["Check actor isolation warnings", "Avoid main-thread work in async callbacks", "Test cancellation and retries"],
  },
  data: {
    session: ["SwiftData", "Core Data", "data"],
    hig: ["lists", "tables", "forms"],
    evolution: ["persistence", "macros"],
    validation: ["Test migration and empty-state paths", "Verify list identity is stable", "Check persistence errors surface clearly"],
  },
  testing: {
    session: ["Swift Testing", "XCTest", "debugging"],
    hig: ["feedback", "errors"],
    evolution: ["testing", "macros"],
    validation: ["Run smallest meaningful test first", "Classify compile vs assertion vs environment failures", "Keep deterministic fixtures"],
  },
  "app-store": {
    session: ["App Store", "TestFlight", "StoreKit"],
    hig: ["privacy", "settings", "notifications"],
    evolution: ["availability"],
    validation: ["Check archive/export path", "Verify privacy manifest and signing", "Run upload or package smoke test"],
  },
  accessibility: {
    session: ["accessibility", "VoiceOver", "SwiftUI accessibility"],
    hig: ["accessibility", "buttons", "color"],
    evolution: ["accessibility"],
    validation: ["Verify labels, traits, focus order", "Test Dynamic Type and contrast", "Audit platform-specific interaction patterns"],
  },
  visionos: {
    session: ["visionOS", "spatial", "RealityKit"],
    hig: ["visionOS", "spatial layout", "immersive"],
    evolution: ["availability"],
    validation: ["Check spatial interaction affordances", "Verify window/volume/immersive transitions", "Keep platform-specific APIs guarded"],
  },
  macos: {
    session: ["macOS", "SwiftUI macOS", "AppKit"],
    hig: ["macOS", "menus", "sidebars"],
    evolution: ["availability"],
    validation: ["Use macOS build/run path", "Verify menus, windows, keyboard commands", "Inspect unified logs for action paths"],
  },
  localization: {
    session: ["localization", "String Catalogs", "Xcode localization", "App Store Connect screenshots"],
    hig: ["language", "text", "layout", "right-to-left"],
    evolution: ["availability"],
    validation: ["Export/import .xcloc and verify translation completeness", "Test RTL layout with pseudo-localization", "Verify screenshot locale cold-launch via -AppleLanguages", "Check String Catalog comment coverage for translator context"],
  },
};

function analyzeQuery(query: string) {
  const normalized = query.toLowerCase().replace(/[^a-z0-9+.# ]+/g, " ").replace(/\s+/g, " ").trim();
  const words = normalized.split(" ").filter(Boolean);
  const platformTerms = APPLE_PLATFORM_TERMS.filter((term) => words.includes(term));
  const frameworkTerms = APPLE_FRAMEWORK_TERMS.filter((term) => normalized.includes(term));
  return {
    normalized,
    platformTerms,
    frameworkTerms,
    isPlatformOnly: words.length > 0 && words.every((word) => APPLE_PLATFORM_TERMS.includes(word)),
  };
}

function judgeHit(query: string, hit: SearchHitWithJudgment): NonNullable<SearchHitWithJudgment["judgment"]> {
  const q = query.toLowerCase();
  const signals = analyzeQuery(query);
  const reasons: string[] = [];
  const caveats: string[] = [];
  const next = hit.kind === "session"
    ? ["wwdc_get_session", "wwdc_session_deep_link"]
    : hit.kind === "tutorial"
      ? ["apple_tutorial_get"]
    : hit.kind === "hig"
      ? ["apple_hig_search", "apple_doc_lookup"]
      : hit.kind === "doc"
        ? ["apple_doc_get", "apple_doc_lookup"]
        : ["apple_swift_evolution_get"];

  if (hit.title.toLowerCase().includes(q)) reasons.push("query appears in title");
  if ((hit.snippet ?? "").toLowerCase().includes(q)) reasons.push("query appears in indexed snippet");
  if ((hit.topics ?? []).some((topic) => topic.toLowerCase().includes(q))) reasons.push("query appears in topics/status");
  if ((hit.platforms ?? []).some((platform) => signals.platformTerms.includes(platform.toLowerCase()))) reasons.push("query appears in platform metadata");
  if (signals.frameworkTerms.some((term) => `${hit.title} ${(hit.topics ?? []).join(" ")} ${hit.snippet ?? ""}`.toLowerCase().includes(term))) reasons.push("Apple framework term matches indexed metadata");
  // A multiword query can be present in a visible transcript excerpt even if
  // the words are separated by natural language. This is one provisional
  // relevance signal, never two independent votes for high confidence.
  if (reasons.length === 0 && signals.normalized.includes(" ")) {
    const terms = signals.normalized.split(" ").filter((term) => term.length >= 4);
    const shown = `${hit.title} ${hit.snippet ?? ""} ${(hit.topics ?? []).join(" ")}`.toLowerCase();
    if (terms.length >= 2 && terms.every((term) => shown.includes(term)))
      reasons.push("all query terms appear in visible source excerpt");
  }
  if (hit.kind === "session" && hit.year && hit.year >= 2024 && reasons.length === 0) {
    caveats.push("visible title and snippet do not show the match; inspect the full session/transcript before citing");
  }
  if (hit.kind === "session" && reasons.length === 1 && reasons[0] === "query appears in indexed snippet") {
    caveats.push("match appears only in a source excerpt; verify the session context before treating it as guidance");
  }
  if (!hit.snippet) caveats.push("no snippet available for this hit");
  if (hit.kind === "session" && !hit.year) caveats.push("session year missing");
  if (signals.isPlatformOnly) caveats.push("platform-only query is broad; add framework, API, or failure symptom for audit-grade guidance");

  // STD-OUT-1 (W3): the per-hit judgment leaves the server only as a
  // coarse relevance band — a field named `confidence` invites
  // boundary-walking of the judgment layer (same rule as W1's audit fix).
  const rawBand = reasons.length >= 2 ? "high" : reasons.length === 1 ? "medium" : "low";
  // A single match in a source excerpt proves a mention, not that the
  // surrounding session answers the user's question. Do not promote it.
  const excerptOnly = hit.kind === "session" && reasons.length === 1 && reasons[0] === "query appears in indexed snippet";
  const relevance_band = excerptOnly ? "low" : signals.isPlatformOnly && rawBand === "high" ? "medium" : rawBand;
  return { relevance_band, reasons, caveats, suggested_next_tools: next };
}

function judgeSearch(query: string, hits: SearchHitWithJudgment[], total: number, hybrid: boolean, embeddingsState: EmbeddingsState = hybrid ? "available" : "unavailable", ingestStatus = [] as ReturnType<typeof listIngestStatus>) {
  const signals = analyzeQuery(query);
  const top = hits[0]?.judgment?.relevance_band ?? "low";
  const relevance_band = total === 0 ? "low" : top;
  const caveats: string[] = [];
  const indexedItems = ingestStatus.reduce((sum, row) => sum + row.itemsIngested, 0);
  if (total === 0 && indexedItems === 0) {
    caveats.push("local index appears empty; run `npm run ingest:all` or `npm run ingest:wwdc -- --year 2024 --year 2025`");
  } else if (total === 0) {
    caveats.push("no indexed matches; broaden query or run targeted ingest");
  }
  if (signals.isPlatformOnly) caveats.push("platform-only query is broad; add framework, API, error text, or app feature before making code changes");
  if (embeddingsState === "unavailable") {
    caveats.push("semantic rerank unavailable; results use FTS only");
  } else if (embeddingsState === "loading") {
    // TL-092: the bounded probe timed out while the model was still
    // loading — a transient state, not a failure. Name it so the wire
    // output stays a pure function of (inputs + disclosed service state).
    caveats.push("semantic rerank still loading; FTS-only results for now (repeat the query later for hybrid rerank)");
  }
  if (hits.length < total) caveats.push("more results available via offset");
  return {
    relevance_band,
    basis: hits.slice(0, 3).map((hit) => `${hit.kind}:${hit.id}`),
    caveats,
    suggested_next_tools: total === 0 ? ["wwdc_ingest_status", "wwdc_list_topics", "wwdc_list_years"] : [...new Set(hits.flatMap((hit) => hit.judgment?.suggested_next_tools ?? []))].slice(0, 4),
    answer_readiness: relevance_band === "high" ? "good_seed_context" : relevance_band === "medium" ? "needs_follow_up" : "insufficient_context",
  };
}

function uniqueTerms(terms: Array<string | undefined>): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const term of terms) {
    const clean = term?.trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(clean);
  }
  return result;
}

function splitAuditTerms(value?: string): string[] {
  if (!value) return [];
  const words = value
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9+.#]+/)
    .map((word) => word.trim())
    .filter((word) => word.length >= 3 && !/^(the|and|for|with|from|when|that|this|will|does|not|are|was|have|has|into|main)$/i.test(word));
  const phrases: string[] = [];
  for (let i = 0; i < words.length - 1; i++) {
    phrases.push(`${words[i]} ${words[i + 1]}`);
  }
  return [...words, ...phrases];
}

function auditArchetypeTerms(args: {
  focus: z.infer<typeof swiftAuditFocusArg>;
  platforms: Array<z.infer<typeof platformArg>>;
  frameworks: string[];
  feature?: string;
  symptom?: string;
}): string[] {
  const text = `${args.focus} ${args.platforms.join(" ")} ${args.frameworks.join(" ")} ${args.feature ?? ""} ${args.symptom ?? ""}`.toLowerCase();
  const terms: string[] = [];
  const macTarget = args.platforms.length === 0 || args.platforms.includes("macOS");
  if (macTarget && /\b(menu|status item|command|window|appkit)\b/.test(text)) {
    terms.push("menu bar", "menus", "keyboard shortcuts", "windows", "AppKit", "SwiftUI macOS", "NSStatusItem", "NSWindow", "commands");
  }
  if (/\b(clipboard|paste|pasteboard|nspasteboard)\b/.test(text)) {
    terms.push("clipboard", "paste", "keyboard shortcuts", "privacy", "NSPasteboard");
  }
  if (/screenshot|screen capture|annotation|export/.test(text)) {
    terms.push("screen capture", "screenshots", "ScreenCaptureKit", "Photos", "ShareLink", "Vision");
  }
  if (/localized screenshot|app store screenshot|app store connect|screenshot localization|localizeshots|subscription review|review screenshot/.test(text)) {
    terms.push(
      "App Store Connect",
      "App Store Review",
      "App Store screenshots",
      "localized screenshots",
      "localization",
      "ScreenCaptureKit",
      "StoreKit",
      "subscriptions",
      "paywall",
      "review screenshot",
      "privacy",
      "metadata",
    );
  }
  if (/\b(display|monitor|brightness|nsscreen|hdr|color)\b|color profile|display profile/.test(text)) {
    terms.push("display", "external display", "monitor", "NSScreen", "HDR", "color management", "Display P3", "EDR", "ScreenCaptureKit");
  }
  if (/\b(reader|training|lesson|course|curriculum|hls|video|avkit|avplayer|magic link|keychain|auth|authentication|universal link|applinks|safari|web purchase|booking|critique)\b/.test(text)) {
    terms.push("reader app", "training app", "SwiftUI navigation", "AVKit", "HLS", "AVPlayer", "AuthenticationServices", "Associated Domains", "universal links", "Keychain", "SafariServices", "web purchase", "forms", "booking", "submission");
  }
  if (/file browser|file explorer|finder|sidebar|drag|drop|file navigation|open panel|quick look/.test(text)) {
    terms.push("Finder", "file browser", "sidebar", "NavigationSplitView", "outline", "tables", "drag and drop", "Quick Look", "NSOpenPanel", "Uniform Type Identifiers", "File Provider");
  }
  if (/window switcher|app switcher|tab switcher|alt tab|mission control|spaces|minimized|focus/.test(text)) {
    terms.push("window switcher", "app switcher", "window management", "NSWindow", "WindowGroup", "keyboard shortcuts", "focus", "accessibility");
  }
  if (/game|gamekit|leaderboard|match|turn/.test(text)) {
    terms.push("GameKit", "leaderboards", "multiplayer games", "StoreKit", "App Store");
  }
  if (/\b(camera|avfoundation|photo|framing)\b/.test(text)) {
    terms.push("AVFoundation", "camera capture", "Photos", "privacy", "StoreKit");
  }
  if (/voice|audio|push|notification|deeplink|deep link/.test(text)) {
    terms.push("AVAudioSession", "audio", "UserNotifications", "deep links", "background tasks");
  }
  if (/\b(appintents|app intents|intent)\b/.test(text)) {
    terms.push("App Intents", "Shortcuts", "actions", "Spotlight");
  }
  return terms;
}

function auditArchetypeValidationTerms(args: {
  focus: z.infer<typeof swiftAuditFocusArg>;
  platforms: Array<z.infer<typeof platformArg>>;
  frameworks: string[];
  feature?: string;
  symptom?: string;
}): string[] {
  const text = `${args.focus} ${args.platforms.join(" ")} ${args.frameworks.join(" ")} ${args.feature ?? ""} ${args.symptom ?? ""}`.toLowerCase();
  const terms: string[] = [];
  if (args.platforms.includes("iOS") && /keyboard/.test(text) && /dismiss|textfield|search|menu/.test(text)) {
    terms.push(
      "Reproduce on iPhone with the software keyboard shown, then try opening the menu and navigating back",
      "Inspect SwiftUI FocusState: clear the focused TextField when the user's action should dismiss the keyboard",
      "If the field is inside a scrollable view, verify scrollDismissesKeyboard behavior; do not assume it affects non-scroll controls",
      "Retest menu access with VoiceOver, Dynamic Type, hardware keyboard, and software keyboard on supported iOS versions",
    );
  }
  if (/\b(display|monitor|brightness|nsscreen|hdr|color)\b|color profile|display profile/.test(text)) {
    terms.push("Test internal, external, mirrored, and disconnected display states", "Verify HDR/EDR and color-profile behavior on supported displays", "Handle NSScreen changes without stale monitor state");
  }
  if (/\b(reader|training|lesson|course|curriculum|hls|video|avkit|avplayer|magic link|keychain|auth|authentication|universal link|applinks|safari|web purchase|booking|critique)\b/.test(text)) {
    terms.push(
      "Test signed-out, expired-token, locked-content, and member-tier states",
      "Verify universal-link and custom-scheme magic-link sign-in on device",
      "Confirm HLS stream URLs are authenticated and never bypass membership gates",
      "Test booking and submission forms for loading, error, success, and no-credit states",
      "Verify web purchase handoff avoids in-app pricing for reader-app compliance",
    );
  }
  if (/file browser|file explorer|finder|sidebar|drag|drop|file navigation|open panel|quick look/.test(text)) {
    terms.push("Verify sidebar selection, keyboard focus, and empty/error states", "Test drag/drop plus file import/export permissions", "Check Quick Look or preview fallback for unsupported file types");
  }
  if (/window switcher|app switcher|tab switcher|alt tab|mission control|spaces|minimized|focus/.test(text)) {
    terms.push("Test minimized, full-screen, multi-space, and multi-display windows", "Verify keyboard-only window switching and accessibility focus", "Avoid presenting stale or hidden NSWindow references");
  }
  if (/\b(clipboard|paste|pasteboard|nspasteboard)\b/.test(text)) {
    terms.push("Verify pasteboard privacy prompts and failure states", "Test copy/paste with text, files, and unavailable pasteboard contents");
  }
  if (/screenshot|screen capture|annotation|export/.test(text)) {
    terms.push("Verify ScreenCaptureKit permissions, denied states, and capture target changes", "Test export/share paths and Photos authorization states");
  }
  if (/localized screenshot|app store screenshot|app store connect|screenshot localization|localizeshots|subscription review|review screenshot/.test(text)) {
    terms.push(
      "Validate every App Store locale has metadata and screenshot assets before submit",
      "Verify StoreKit products load, purchase, restore, and entitlement refresh outside screenshot QA mode",
      "Confirm subscription review screenshots match live pricing and are COMPLETE in App Store Connect",
      "Run Mac App Store target build and inspect bundled resources for scripts or non-review-safe tooling",
    );
  }
  return terms;
}

function auditDocHints(args: {
  focus: z.infer<typeof swiftAuditFocusArg>;
  platforms: Array<z.infer<typeof platformArg>>;
  frameworks: string[];
  feature?: string;
  symptom?: string;
  archetypeTerms: string[];
}): AppleDocHint[] {
  const auditText = `${args.focus} ${args.platforms.join(" ")} ${args.frameworks.join(" ")} ${args.feature ?? ""} ${args.symptom ?? ""}`.toLowerCase();
  const macTarget = args.platforms.length === 0 || args.platforms.includes("macOS");
  const hints = APPLE_DOC_HINTS.filter((hint) =>
    (macTarget || (!hint.path.startsWith("appkit/") && hint.id !== "commands")) &&
    hint.terms.some((term) => auditTextMatchesTerm(auditText, term)));
  return hints.slice(0, 10);
}

function auditTextMatchesTerm(auditText: string, term: string): boolean {
  const normalized = term.toLowerCase().trim();
  if (!normalized) return false;
  if (/\s/.test(normalized)) return auditText.includes(normalized);
  return new RegExp(`\\b${normalized.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(auditText);
}

function auditPathwayHints(args: {
  focus: z.infer<typeof swiftAuditFocusArg>;
  platforms: Array<z.infer<typeof platformArg>>;
  frameworks: string[];
  feature?: string;
  symptom?: string;
}): Array<{ id: string; title: string; reason: string }> {
  const text = `${args.focus} ${args.platforms.join(" ")} ${args.frameworks.join(" ")} ${args.feature ?? ""} ${args.symptom ?? ""}`.toLowerCase();
  const pathways: Array<{ id: string; title: string; reason: string }> = [];
  const add = (id: string, title: string, reason: string) => {
    if (!pathways.some((p) => p.id === id)) pathways.push({ id, title, reason });
  };
  const macTarget = args.platforms.length === 0 || args.platforms.includes("macOS");
  if (macTarget && /\b(menu|status item|command|nsstatusitem)\b/.test(text)) add("macos-menu-bar-utilities", "macOS menu bar utilities", "menu/status-item archetype");
  if (macTarget && /\b(display|monitor|brightness|nsscreen|hdr|color)\b|color profile|display profile/.test(text)) add("macos-display-monitor-tools", "macOS display and monitor tools", "display/monitor archetype");
  if (/\b(reader|training|lesson|course|curriculum|hls|video|avkit|avplayer|magic link|keychain|auth|authentication|universal link|applinks|safari|web purchase|booking|critique)\b/.test(text)) add("ios-reader-authenticated-video-training", "iOS reader and authenticated video training apps", "reader/authenticated-video training archetype");
  if (macTarget && /file browser|file explorer|finder|sidebar|drag|drop|quick look/.test(text)) add("macos-file-browser-navigation", "macOS file browser navigation", "Finder-style navigation archetype");
  if (macTarget && /window switcher|app switcher|tab switcher|alt tab|mission control|spaces|minimized|focus/.test(text)) add("macos-window-app-switcher", "macOS window and app switchers", "window/app switcher archetype");
  if (macTarget && /\b(clipboard|paste|pasteboard|nspasteboard)\b/.test(text)) add("macos-clipboard-workflows", "macOS clipboard workflows", "pasteboard archetype");
  if (/screenshot|screen capture|annotation|export/.test(text)) add("screenshot-capture-tools", "Screenshot and capture tools", "screen capture archetype");
  if (/localized screenshot|app store screenshot|app store connect|screenshot localization|localizeshots|subscription review|review screenshot/.test(text)) add("app-store-localized-screenshot-workflows", "App Store localized screenshot workflows", "localized screenshot and App Store submission archetype");
  if (/game|gamekit|leaderboard|match|turn|storekit/.test(text)) add("gamekit-storekit-games", "GameKit and StoreKit games", "game monetization archetype");
  if (/\b(camera|avfoundation|photo|framing)\b/.test(text)) add("camera-capture-export", "Camera capture and export", "camera/export archetype");
  if (/voice|audio|push|notification|deeplink|deep link/.test(text)) add("voice-audio-push-workflows", "Voice, audio, and push workflows", "audio/push archetype");
  if (/\b(appintents|app intents|intent)\b/.test(text)) add("app-intents-automation", "App Intents automation", "App Intents archetype");
  return pathways;
}

function diagnoseWeakHits(args: {
  focus: z.infer<typeof swiftAuditFocusArg>;
  platforms: Array<z.infer<typeof platformArg>>;
  frameworks: string[];
  featureTerms: string[];
  archetypeTerms: string[];
  hig: SearchHitWithJudgment[];
}) {
  const usefulTerms = uniqueTerms([
    ...args.featureTerms,
    ...args.archetypeTerms,
    ...args.frameworks,
    ...args.platforms,
    args.focus,
  ])
    .flatMap((term) => term.toLowerCase().split(/[^a-z0-9]+/))
    .filter((term) => term.length >= 4 && !["swift", "swiftui", "macos", "ios"].includes(term));
  const weak_hig_hits = args.hig
    .filter((hit) => {
      const haystack = `${hit.id} ${hit.title} ${hit.snippet ?? ""} ${(hit.topics ?? []).join(" ")}`.toLowerCase();
      return usefulTerms.length > 0 && !usefulTerms.some((term) => haystack.includes(term));
    })
    .map((hit) => ({
      id: hit.id,
      title: hit.title,
      reason: "No feature, framework, platform, or archetype term matched this HIG hit; treat as weak supporting evidence.",
    }));
  return {
    weak_hig_hits,
    notes: weak_hig_hits.length
      ? ["Some HIG hits are weak or generic; prefer direct Apple docs and archetype pathways before code changes."]
      : [],
  };
}

function auditSourceCoverage(db: DatabaseType) {
  const count = (table: string) => (db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as any).c as number;
  return {
    sessions: count("sessions"),
    tutorials: count("tutorials"),
    hig: count("hig_entries"),
    evolution: count("evolution"),
    docs: count("apple_docs"),
    pathways: count("pathways"),
    sample_code: count("sample_code"),
  };
}

/**
 * TL-202: per-dimension population of the sessions table. A browse face
 * whose dimension is entirely unpopulated must say so on its face — an
 * empty result rendered as a real ranking ("# Topics (top 0)") claims the
 * sessions have no topics, when the truth is the corpus never carried the
 * metadata. Same honesty rule as TL-194's deprecation states and the
 * TL-005/TL-020 disclosure vocabulary.
 */
function sessionDimensionCoverage(db: DatabaseType) {
  const row = db.prepare(
    `SELECT COUNT(*) AS total,
       SUM(CASE WHEN topics IS NOT NULL AND topics NOT IN ('[]', '') THEN 1 ELSE 0 END) AS topics,
       SUM(CASE WHEN platforms IS NOT NULL AND platforms NOT IN ('[]', '') THEN 1 ELSE 0 END) AS platforms,
       SUM(CASE WHEN speakers IS NOT NULL AND speakers NOT IN ('[]', '') THEN 1 ELSE 0 END) AS speakers
     FROM sessions`,
  ).get() as { total: number; topics: number | null; platforms: number | null; speakers: number | null };
  return {
    total: row.total,
    topics: row.topics ?? 0,
    platforms: row.platforms ?? 0,
    speakers: row.speakers ?? 0,
  };
}

function pickTopSearchHits(
  searches: Array<{ query: string; hits: SearchHitWithJudgment[] }>,
  limit: number,
): SearchHitWithJudgment[] {
  const seen = new Set<string>();
  const picked: SearchHitWithJudgment[] = [];
  for (const search of searches) {
    for (const hit of search.hits) {
      const key = `${hit.kind}:${hit.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      picked.push(hit);
      if (picked.length >= limit) return picked;
    }
  }
  return picked;
}

function pickRankedAuditHits(
  searches: Array<{ query: string; hits: SearchHitWithJudgment[]; priority: number }>,
  limit: number,
  request: { feature?: string; symptom?: string; platforms?: string[] } = {},
): SearchHitWithJudgment[] {
  // Generic framework and transcript-only hits are context, not proof of a
  // specific feature or user-visible failure. Require a visible evidence term.
  const exactSymbols = (request.feature?.match(/\b[A-Za-z]+[a-z][A-Z][A-Za-z]*\b/g) ?? []).map((v) => v.toLowerCase());
  const stop = /^(swiftui|ios|iphone|ipad|macos|application|screen|using|there|where|which|should|could|would|their|after|before|does|while|blocks|main|view|with|menu|prepare)$/;
  const featureTerms = [...new Set((request.feature ?? "").toLowerCase().match(/[a-z]{5,}/g) ?? [])]
    .filter((term) => !stop.test(term));
  const symptomTerms = [...new Set((request.symptom ?? "").toLowerCase().match(/[a-z]{7,}/g) ?? [])]
    .filter((term) => !stop.test(term));
  const relevant = (hit: SearchHitWithJudgment) => {
    const visible = [hit.title, hit.snippet ?? "", ...(hit.topics ?? [])].join(" ").toLowerCase();
    if (request.platforms?.length === 1 && request.platforms[0] === "iOS" &&
        /\b(mac app|macos|appkit|nswindow|nsstatusitem)\b/i.test(hit.title) &&
        !/\b(ios|iphone|uikit)\b/i.test(hit.title)) return false;
    if (exactSymbols.some((term) => visible.includes(term))) return true;
    const featureMatched = featureTerms.filter((term) => visible.includes(term));
    const symptomMatched = symptomTerms.some((term) => visible.includes(term));
    if (request.feature && request.symptom) return featureMatched.length > 0 && symptomMatched;
    // HIG navigation patterns are supporting context for an exact API feature,
    // but not direct proof of a reported app failure or a WWDC session.
    if (hit.kind === "hig" && request.feature && !request.symptom) {
      const conceptTerms = request.feature.replace(/([a-z])([A-Z])/g, "$1 $2")
        .toLowerCase().match(/[a-z]{6,}/g) ?? [];
      if (conceptTerms.some((term) => visible.includes(term))) return true;
    }
    if (exactSymbols.length) return false;
    if (request.feature) return featureMatched.length >= Math.min(2, featureTerms.length);
    return symptomTerms.length === 0 || symptomMatched;
  };
  const best = new Map<string, SearchHitWithJudgment & { priority: number }>();
  for (const search of searches) {
    for (const hit of search.hits) {
      if (!relevant(hit)) continue;
      const key = `${hit.kind}:${hit.id}`;
      const current = best.get(key);
      const ranked = { ...hit, priority: search.priority };
      if (!current || ranked.priority < current.priority || (ranked.priority === current.priority && (ranked.score ?? 0) < (current.score ?? 0))) {
        best.set(key, ranked);
      }
    }
  }
  const rows = [...best.values()].sort((a, b) => a.priority - b.priority || (a.score ?? 0) - (b.score ?? 0));
  return rows.slice(0, limit).map(({ priority, ...hit }) => hit);
}

export function buildSwiftAuditSummary(args: {
  focus: z.infer<typeof swiftAuditFocusArg>;
  platforms: Array<z.infer<typeof platformArg>>;
  frameworks: string[];
  feature?: string;
  symptom?: string;
  totalMatches: number;
  indexedItems: number;
  sourceCoverage?: ReturnType<typeof auditSourceCoverage>;
  evidence: SearchHitWithJudgment[];
}) {
  const caveats: string[] = [];
  const evidenceText = args.evidence.map((hit) =>
    `${hit.title} ${hit.snippet ?? ""} ${(hit.topics ?? []).join(" ")}`.toLowerCase());
  const substantiates = (request?: string): boolean => {
    if (!request) return true;
    const terms = uniqueTerms(splitAuditTerms(request)
      .filter((term) => term.length >= 5 && !term.includes(" ")))
      .map((term) => term.toLowerCase())
      .filter((term) => !/^(iphone|ipad|macos|swiftui|screen|using|blocks)$/i.test(term));
    if (terms.length === 0) return true;
    return evidenceText.some((text) => terms.filter((term) => text.includes(term)).length >= Math.min(2, terms.length));
  };
  const requestedSymbols = [...new Set(
    args.feature?.match(/\b[A-Za-z]*[a-z][A-Z][A-Za-z0-9]*\b/g) ?? [],
  )];
  const symbolsVerified = requestedSymbols.every((symbol) =>
    evidenceText.some((source) => source.includes(symbol.toLowerCase())));
  const sourceFamilies = new Set(args.evidence.map((source) => source.kind));
  const corroborated = sourceFamilies.size >= 2 && (sourceFamilies.has("doc") || sourceFamilies.has("hig"));
  const directEvidence = substantiates(args.feature) && substantiates(args.symptom) && symbolsVerified && corroborated;
  if (!symbolsVerified) caveats.push("No direct indexed evidence for Apple API symbol(s): " + requestedSymbols.join(", ") + "; confirm the official API documentation before code changes");
  if (!corroborated && (args.feature || args.symptom)) caveats.push("No indexed Apple API documentation or HIG excerpt corroborates the requested change across source families");
  if (!directEvidence) caveats.push("top source matches do not directly substantiate the requested feature or symptom; verify a focused Apple reference before code changes");
  if (args.indexedItems === 0) caveats.push("local index appears empty; run `npm run ingest:all` before relying on this audit");
  if (args.sourceCoverage?.hig === 0) caveats.push("HIG index is empty; run `npm run ingest:hig`");
  if (args.sourceCoverage?.tutorials === 0) caveats.push("tutorial index is empty; run `npm run ingest:tutorials`");
  if (args.sourceCoverage?.evolution === 0) caveats.push("Swift Evolution index is empty; run `npm run ingest:evolution`");
  if (args.totalMatches === 0) caveats.push("no local matches found; broaden focus/frameworks or ingest newer WWDC content");
  if (args.platforms.length === 0) caveats.push("platform not specified; guidance may miss platform-specific HIG/API differences");
  if (!args.feature && !args.symptom && args.focus === "general") caveats.push("general audit is broad; add feature or symptom for sharper recommendations");
  const hasUsefulCoverage = (args.sourceCoverage?.sessions ?? 0) > 0 && (args.sourceCoverage?.hig ?? 0) > 0;
  const readiness = args.evidence.length >= 3 && caveats.length === 0 && hasUsefulCoverage
    ? "ready_for_code_review"
    : args.evidence.length > 0
      ? "seed_context_only"
      : "insufficient_context";
  // STD-OUT-1 (anti-extraction standard §4): the audit's confidence is
  // computed internally, but only a coarse readiness band may leave the
  // server — a field named `confidence` (even categorical) invites
  // boundary-walking of the audit judgment layer, so the public summary
  // carries `readiness_band` (high / medium / low) and nothing finer.
  const confidence: "high" | "medium" | "low" =
    !directEvidence ? "low" : args.totalMatches >= 5 && hasUsefulCoverage ? "high" : args.totalMatches > 0 ? "medium" : "low";
  return {
    readiness_band: confidence,
    readiness,
    caveats,
    next_tools: ["wwdc_get_session", "apple_hig_search", "apple_swift_evolution_get", "apple_doc_lookup"],
    source_coverage: args.sourceCoverage,
  };
}

export function registerAllTools(
  server: McpServer,
  db: DatabaseType,
  opts: { dbFreshlyCreated?: boolean } = {},
): void {
  // ---------- wwdc_search ----------
  server.registerTool(
    "wwdc_search",
    {
      title: "Search WWDC + Apple docs",
      description:
        "Full-text + semantic search across WWDC sessions, Apple documentation, tutorials, HIG, and Swift Evolution. Returns ranked hits with snippets. When the local embedding model is available, hybrid FTS + vector reranking is used; otherwise search falls back to FTS only. Start here for a general topic or question across sources. Skip the narrower searches after using this unless you need them: wwdc_transcript_search (exact words spoken in a talk) or wwdc_sessions_for_api (one known API symbol). Skip apple_search_all for the same query -- it overlaps this search without its filters and judgment.",
      inputSchema: {
        query: queryArg,
        kinds: z.array(z.enum(["session", "doc", "tutorial", "hig", "evolution"])).default(["session", "doc", "tutorial", "hig", "evolution"]),
        year: z.number().int().optional().describe("Restrict WWDC sessions to an exact year (sessions only — tutorials, docs, HIG, and evolution results are not year-filtered)."),
        year_min: z.number().int().optional().describe("Restrict WWDC sessions to this year or newer (sessions only)."),
        year_max: z.number().int().optional().describe("Restrict WWDC sessions to this year or older (sessions only)."),
        topics: z.array(z.string().min(1)).default([]).describe("Require WWDC session topics/status text to include every value."),
        platforms: z.array(z.string().min(1)).default([]).describe("Require WWDC session platforms to include every value."),
        require_transcript: z.boolean().default(false).describe("Only return WWDC sessions with transcript text."),
        judgment: z.boolean().default(true).describe("Include per-hit and overall search judgment metadata."),
        detail: detailArg,
        limit: limitArg,
        offset: offsetArg,
        format: formatArg,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ query, kinds, year, year_min, year_max, topics, platforms, require_transcript, judgment, detail, limit, offset, format }) => {
      // A CamelCase API name is a symbol, not two generic English words.
      const isApiSymbol = /^[A-Za-z]*[a-z][A-Z][A-Za-z0-9]*$/.test(query);
      const fts = isApiSymbol ? '"' + query + '"' : ftsQuote(query);
      const runKinds = (ftsQuery: string): { hits: SearchHitWithJudgment[]; total: number } => {
        const acc: SearchHitWithJudgment[] = [];
        let accTotal = 0;
        if (kinds.includes("session")) {
          const { hits: h, total: t } = searchSessionsFts(db, ftsQuery, limit, offset, {
            year,
            yearMin: year_min,
            yearMax: year_max,
            topics,
            platforms,
            requireTranscript: require_transcript,
          });
          acc.push(...h);
          accTotal += t;
        }
        if (kinds.includes("tutorial")) {
          const { hits: h, total: t } = searchTutorialsFts(db, ftsQuery, limit, offset);
          acc.push(...h); accTotal += t;
        }
        if (kinds.includes("doc")) {
          const { hits: h, total: t } = searchAppleDocsFts(db, ftsQuery, limit, offset);
          acc.push(...h); accTotal += t;
        }
        if (kinds.includes("hig")) {
          const { hits: h, total: t } = searchHigFts(db, ftsQuery, limit, offset);
          acc.push(...h); accTotal += t;
        }
        if (kinds.includes("evolution")) {
          const { hits: h, total: t } = searchEvolutionFts(db, ftsQuery, limit, offset);
          acc.push(...h); accTotal += t;
        }
        return { hits: acc, total: accTotal };
      };

      let { hits, total } = runKinds(fts);
      // Typo tolerance: one misspelled token makes the strict all-terms
      // search return nothing. Retry once with any-term matching and label
      // it, instead of dead-ending at zero hits.
      let fallback: "or_relaxed" | undefined;
      if (total === 0 && !isApiSymbol) {
        const ftsOr = ftsQuoteOr(query);
        if (ftsOr && ftsOr !== fts) {
          const relaxed = runKinds(ftsOr);
          if (relaxed.total > 0) {
            hits = relaxed.hits;
            total = relaxed.total;
            fallback = "or_relaxed";
          }
        }
      }

      // Semantic rerank is optional and must never block a search answer.
      // With nothing indexed/matched there is nothing to rerank, so skip
      // the embedding probe entirely: a first-time user on an empty index
      // gets the honest "index appears empty" verdict below immediately
      // instead of waiting on a first model download/load. Otherwise the
      // probe is time-bounded (WWDC_EMBED_TIMEOUT_MS, default 3000ms) and
      // search falls back to FTS-only while the model is still loading.
      const ingestStatus = listIngestStatus(db);
      const embedTimeoutMs = Number(process.env.WWDC_EMBED_TIMEOUT_MS ?? 3000);
      const probeMs = Number.isFinite(embedTimeoutMs) ? embedTimeoutMs : 3000;
      // TL-092: tri-state probe. "loading" (bounded probe timed out while
      // init still in-flight) must not render the "unavailable" caveat —
      // the cold-call and warm-call wire text would otherwise differ by
      // process age alone. <=1 hit skips the probe entirely (unchanged:
      // nothing to rerank, "unavailable" state preserved as before).
      // TL-209: when the index actually carries embeddings for the
      // requested kinds, the rerank decision must not ride on that probe
      // race — a fresh process whose model is still loading inside the
      // probe bound answers in FTS order while a warm process reranks,
      // so identical args returned different hit lists across sessions
      // (probe gap NONDETERMINISTIC_SAME_INPUT). On an indexed corpus
      // the search therefore waits for the terminal embeddings state
      // inside a decisive budget: "available" / "unavailable" are then
      // functions of the index and the environment, not of call timing
      // (TL-006). The TL-005 probe bound still governs the
      // no-embeddings path unchanged — with zero stored vectors the
      // rerank is a no-op, so no wait is owed and the TL-092 disclosure
      // behaviour is preserved exactly. If the decisive budget ever
      // expires with init still in flight, the state stays honestly
      // "loading" and FTS order stands for that call.
      const embeddingsIndexed = hits.length > 1 && countEmbeddings(db, kinds.map((k) => k)) > 0;
      const embeddingsState: EmbeddingsState = hits.length > 1
        ? await checkEmbeddingsState(embeddingsIndexed ? Math.max(probeMs, EMBEDDINGS_READY_BUDGET_MS) : probeMs)
        : "unavailable";
      const embeddingsOn = embeddingsState === "available";
      if (embeddingsOn && hits.length > 1) {
        try {
          const vecHits = await semanticSearch(db, query, kinds.map((k) => k), Math.max(limit * 2, 20));
          const scoreMap = new Map(vecHits.map((v) => [`${v.kind}:${v.docId.split(":")[1] ?? v.docId}`, v.score]));
          // TL-209: total order — vector score desc, then the hit's
          // incoming FTS position (itself a total order after the
          // queries.ts tie-breaks), so tied scores can never reorder
          // across runs.
          const decorated = hits.map((h, i) => ({ h, i }));
          decorated.sort((x, y) =>
            ((scoreMap.get(`${y.h.kind}:${y.h.id}`) ?? 0) - (scoreMap.get(`${x.h.kind}:${x.h.id}`) ?? 0)) || (x.i - y.i));
          hits = decorated.map((d) => d.h);
        } catch { /* fallback to FTS only */ }
      }

      const page = hits.slice(0, limit);
      const judgedPage = page.map((hit) => judgment || detail === "detailed" ? { ...hit, judgment: judgeHit(query, hit) } : hit);
      const searchJudgment = judgment || detail === "detailed" ? judgeSearch(query, judgedPage, total, embeddingsOn, embeddingsState, ingestStatus) : undefined;
      if (fallback && searchJudgment) {
        searchJudgment.caveats.push("No all-terms match (a term may be misspelled); showing broader any-term matches.");
      }
      if (isApiSymbol && total === 0 && searchJudgment) {
        searchJudgment.caveats.push("No exact indexed matches for this API symbol under the chosen filters. Expand the year range or search the separated words as a broader, non-exact query.");
      }
      // First-class no-hit disclosure (TestLabs Job 6, GAP-01): the fallback
      // label must not live only in the machine `fallback` field and a
      // caveat nested under judgment. A query naming a target that matches
      // nothing in full (e.g. a session that does not exist) otherwise
      // presents partial matches at the top of the answer as if they
      // answered it. State the no-hit first, in both output formats.
      const fallbackNotice = fallback
        ? `No result matched the full query "${sanitizeEcho(query)}". The ${total} result${total === 1 ? "" : "s"} below matched only some of its terms (any-term fallback) — partial matches, not a match for the full query.`
        : undefined;
      const yearRequested = year !== undefined || year_min !== undefined || year_max !== undefined;
      if (yearRequested && kinds.some((k) => k !== "session") && searchJudgment) {
        searchJudgment.caveats.push("Year filters apply to WWDC sessions only; tutorial, doc, HIG, and Swift Evolution results are not filtered by year.");
      }
      const normalization = describeQueryNormalization(query);
      const narrowed = normalization.deduped > 0 || normalization.capped;
      if (narrowed && searchJudgment) {
        const bits: string[] = [];
        if (normalization.deduped > 0) bits.push(`removed ${normalization.deduped} duplicate term${normalization.deduped === 1 ? "" : "s"}`);
        if (normalization.capped) bits.push(`limited to the first ${MAX_QUERY_TOKENS} unique terms`);
        searchJudgment.caveats.push(`Query narrowed before execution (${bits.join("; ")}); ${normalization.executedTokens} of ${normalization.rawTokens} searchable terms were used.`);
      }
      const didYouMean = total === 0 ? suggestQueryCorrection(db, query) : null;
      const unmatchedNote = didYouMean?.unmatched_terms?.length
        ? `; no close corpus match for: ${didYouMean.unmatched_terms.join(", ")}`
        : "";
      if (didYouMean && searchJudgment) {
        searchJudgment.caveats.push(`No matches for the query as typed. Did you mean: "${didYouMean.suggested_query}"? (suggested, not run${unmatchedNote})`);
      }
      const contentSafety = scanUntrustedText(judgedPage.map((hit) => `${hit.title}\n${hit.snippet ?? ""}`).join("\n\n"));
      const baseMd = renderSearchMd(query, judgedPage, total, searchJudgment, detail);
      const noticedMd = fallbackNotice
        ? (baseMd.startsWith("# Search:")
            ? baseMd.replace(/^(# Search: .*)$/m, `$1\n\n> **No full match.** ${fallbackNotice}`)
            : `> **No full match.** ${fallbackNotice}\n\n${baseMd}`)
        : baseMd;
      const md = didYouMean ? `${noticedMd}\n\nDid you mean: **${didYouMean.suggested_query}**? (suggested, not run${unmatchedNote})` : noticedMd;
      const data = {
        query,
        ...(fallback ? { fallback } : {}),
        ...(fallbackNotice ? { notice: fallbackNotice } : {}),
        ...(narrowed ? { query_normalization: normalization } : {}),
        ...(didYouMean ? { did_you_mean: didYouMean } : {}),
        filters: { kinds, year, year_min, year_max, topics, platforms, require_transcript, ...(yearRequested ? { year_applies_to: ["session"] } : {}) },
        total,
        count: judgedPage.length,
        hits: judgedPage,
        judgment: searchJudgment,
        content_safety: contentSafety,
        hybrid: embeddingsOn,
      };
      return toolSuccess(formatResponse(format, md, data), data);
    },
  );

  // ---------- wwdc_list_years ----------
  server.registerTool(
    "wwdc_list_years",
    {
      title: "List WWDC years",
      description: "Returns the set of WWDC years present in the local index with session counts.",
      inputSchema: { format: formatArg },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ format }) => {
      const rows = listYears(db);
      const md = `# WWDC years\n\n${rows.map((r) => `- **${r.year}** — ${r.count} sessions`).join("\n")}`;
      return toolSuccess(formatResponse(format, md, { years: rows }), { years: rows });
    },
  );

  // ---------- wwdc_list_topics ----------
  server.registerTool(
    "wwdc_list_topics",
    {
      title: "List WWDC topics",
      description: "Top topics across WWDC sessions with counts (e.g. SwiftUI, Swift, AI, visionOS).",
      inputSchema: { limit: limitArg, format: formatArg },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ limit, format }) => {
      const rows = listTopics(db).slice(0, limit);
      if (rows.length === 0) {
        // TL-202 honesty leg: an unpopulated dimension discloses itself;
        // "(top 0)" must never render as if it were a real ranking.
        const coverage = sessionDimensionCoverage(db);
        if (coverage.total > 0 && coverage.topics === 0) {
          const md = `# Topics (top 0)\n\nTopic data is not populated in this corpus: all ${coverage.total} indexed sessions carry empty topic metadata, so this list is empty because the dimension is unpopulated — not because the sessions have no topics. Rebuild the corpus with \`npm run ingest:wwdc\` to populate topic metadata.`;
          return toolSuccess(formatResponse(format, md, { topics: rows, dimension_unpopulated: "topics" }), { topics: rows, dimension_unpopulated: "topics" });
        }
      }
      const md = `# Topics (top ${rows.length})\n\n${rows.map((r) => `- ${r.topic} — ${r.count}`).join("\n")}`;
      return toolSuccess(formatResponse(format, md, { topics: rows }), { topics: rows });
    },
  );

  // ---------- wwdc_list_pathways ----------
  server.registerTool(
    "wwdc_list_pathways",
    {
      title: "List learning pathways",
      description: "Curated + auto-derived Apple learning pathways (SwiftUI, visionOS, Swift 6, AI, etc.).",
      inputSchema: { category: z.string().optional(), format: formatArg },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ category, format }) => {
      const all = listPathways(db);
      const rows = category ? all.filter((p) => p.category.toLowerCase() === category.toLowerCase()) : all;
      const md = `# Pathways (${rows.length})\n\n${rows.map((p) => `## ${p.title}\n*${p.category}* — ${p.description}\n- id: \`${p.id}\`\n- ${p.steps.length} steps`).join("\n\n")}`;
      return toolSuccess(formatResponse(format, md, { pathways: rows }), { pathways: rows });
    },
  );

  // ---------- wwdc_get_pathway ----------
  server.registerTool(
    "wwdc_get_pathway",
    {
      title: "Get a specific pathway",
      description: "Returns a pathway with its ordered steps (sessions + tutorials + docs).",
      inputSchema: { id: z.string().min(1), format: formatArg },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ id, format }) => {
      const p = getPathway(db, id);
      if (!p) return toolError({ tool: "wwdc_get_pathway", error: "pathway_not_found", status: "not_found", message: `pathway not found: ${sanitizeEcho(id)}`, hint: "Use wwdc_list_pathways to enumerate IDs.", fields: { id: sanitizeEcho(id) } });
      const md = `# ${p.title}\n\n${p.description}\n\n**Category:** ${p.category}\n\n## Steps\n${p.steps.map((s) => `${s.order}. [${s.kind}] ${s.title} — ${s.url}${s.estimatedTime ? ` (${s.estimatedTime})` : ""}`).join("\n")}`;
      return toolSuccess(formatResponse(format, md, p), p);
    },
  );

  // ---------- wwdc_get_session ----------
  server.registerTool(
    "wwdc_get_session",
    {
      title: "Get WWDC session",
      description: "Full record for a WWDC session by id (e.g. wwdc2024-10150). Includes description, topics, transcript, sample-code URLs, related docs.",
      inputSchema: {
        id: z.string().min(1).describe("Session id, e.g. wwdc2024-10150"),
        include_transcript: z.boolean().default(true),
        transcript_chars: z.number().int().min(500).max(25_000).default(8000).describe("Maximum transcript characters to return in markdown/json when transcript is included."),
        include_chapters: z.boolean().default(true),
        include_sample_code: z.boolean().default(true),
        include_related_docs: z.boolean().default(true),
        include_judgment: z.boolean().default(true),
        format: formatArg,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ id, include_transcript, transcript_chars, include_chapters, include_sample_code, include_related_docs, include_judgment, format }) => {
      const s = getSession(db, id);
      if (!s) return toolError({ tool: "wwdc_get_session", error: "session_not_found", status: "not_found", message: `session not found: ${sanitizeEcho(id)}`, hint: "Use wwdc_search or wwdc_list_years → session list.", fields: { id: sanitizeEcho(id) } });
      if (!include_transcript) s.transcript = undefined;
      if (s.transcript && s.transcript.length > transcript_chars) s.transcript = truncate(s.transcript, transcript_chars);
      if (!include_chapters) s.deepLinks = [];
      if (!include_sample_code) s.sampleCodeUrls = [];
      if (!include_related_docs) s.relatedDocs = [];
      // STD-OUT-1 (W3): coverage completeness ships as a coarse band,
      // never as a `confidence` field.
      const sessionJudgment = include_judgment ? {
        coverage_band: s.transcript ? "high" : "medium",
        coverage: {
          has_transcript: Boolean(s.transcript),
          chapter_count: s.deepLinks?.length ?? 0,
          sample_code_count: s.sampleCodeUrls.length,
          related_doc_count: s.relatedDocs.length,
        },
        caveats: [
          ...(s.transcript ? [] : ["transcript unavailable"]),
          ...((s.deepLinks?.length ?? 0) === 0 ? ["chapter deep links unavailable"] : []),
        ],
        suggested_next_tools: ["wwdc_session_deep_link", "wwdc_list_session_code", "apple_doc_lookup"],
      } : undefined;
      const md = renderSessionMd(s, sessionJudgment);
      return toolSuccess(formatResponse(format, md, { ...s, judgment: sessionJudgment }), { ...s, judgment: sessionJudgment });
    },
  );

  // ---------- wwdc_session_deep_link ----------
  server.registerTool(
    "wwdc_session_deep_link",
    {
      title: "Create a deep link into a session",
      description: "Returns a URL with a ?time=SECONDS query so the user jumps straight to a chapter.",
      inputSchema: {
        id: z.string().min(1),
        seconds: z.number().int().min(0).optional(),
        timestamp: z.string().optional().describe("HH:MM:SS or MM:SS — alternative to seconds"),
        format: formatArg,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ id, seconds, timestamp, format }) => {
      const s = getSession(db, id);
      if (!s) return toolError({ tool: "wwdc_session_deep_link", error: "session_not_found", status: "not_found", message: `session not found: ${sanitizeEcho(id)}`, fields: { id: sanitizeEcho(id) } });
      let total = seconds;
      if (total === undefined && timestamp) {
        const rawParts = timestamp.split(":");
        const parts = rawParts.map(Number);
        if (
          rawParts.length < 1 ||
          rawParts.length > 3 ||
          parts.some((part) => !Number.isInteger(part) || part < 0)
        ) {
          return toolError({ tool: "wwdc_session_deep_link", error: "invalid_timestamp", status: "invalid_input", message: "Invalid timestamp. Use HH:MM:SS, MM:SS, or seconds." });
        }
        total = parts.length === 3 ? parts[0]! * 3600 + parts[1]! * 60 + parts[2]! : parts.length === 2 ? parts[0]! * 60 + parts[1]! : parts[0]!;
      }
      if (total === undefined) return toolError({ tool: "wwdc_session_deep_link", error: "missing_time_argument", status: "invalid_input", message: "Provide either `seconds` or `timestamp`." });
      // NOTE (TL-049): no invalid_time_value branch here by design. `seconds`
      // is z.number().int().min(0) and `timestamp` parts are validated as
      // non-negative integers above, so total is always a non-negative
      // integer at this point — the enum would be unreachable contract text.
      const url = deepLinkUrl(s.url, total);
      const md = `[${s.title}](${url}) — ${Math.floor(total / 60)}:${(total % 60).toString().padStart(2, "0")}`;
      return toolSuccess(formatResponse(format, md, { id, url, seconds: total }), { id, url, seconds: total });
    },
  );

  // ---------- wwdc_list_session_code ----------
  server.registerTool(
    "wwdc_list_session_code",
    {
      title: "List sample-code links for a session",
      description: "Returns every sample-code URL Apple linked from the session page (zips, GitHub repos, snippets).",
      inputSchema: { id: z.string().min(1), format: formatArg },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ id, format }) => {
      const refs = listSampleCodeForSession(db, id);
      const md = refs.length
        ? `# Sample code for ${sanitizeEcho(id)}\n\n${refs.map((r) => `- [${r.kind}] ${r.title} — ${r.url}`).join("\n")}`
        : `No sample-code links recorded for ${sanitizeEcho(id)}.`;
      return toolSuccess(formatResponse(format, md, { id, count: refs.length, refs }), { id, count: refs.length, refs });
    },
  );

  // ---------- wwdc_sample_code_grep ----------
  server.registerTool(
    "wwdc_sample_code_grep",
    {
      title: "Grep WWDC sample-code refs",
      description: "Filter all indexed sample-code refs by substring/regex over title and URL (e.g. find sessions with `.zip` or `SwiftData`). Returns what was searched when nothing matches. Use to find sample code by title/URL text across all sessions. To browse projects by year or topic skip this and use wwdc_sample_code_list; for one known session use wwdc_list_session_code.",
      inputSchema: {
        pattern: z.string().min(1).max(MAX_QUERY_CHARS).describe("Regex or literal substring matched against each ref's title and URL."),
        is_regex: z.boolean().default(false),
        limit: limitArg,
        format: formatArg,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ pattern, is_regex, limit, format }) => {
      const rows = db.prepare(`SELECT id, session_id, title, url, kind FROM sample_code`).all() as Array<{ id: string; session_id: string; title: string; url: string; kind: string }>;
      let re: RegExp | null = null;
      if (is_regex) {
        try {
          re = new RegExp(pattern, "i");
        } catch (e: any) {
          return toolError({ tool: "wwdc_sample_code_grep", error: "invalid_regex", status: "invalid_input", message: `Invalid regex: ${sanitizeEcho(e?.message ?? String(e), 120)}` });
        }
      }
      const needle = pattern.toLowerCase();
      const matches = (text: string) => (re ? re.test(text) : text.toLowerCase().includes(needle));
      const hits = rows.filter((r) => matches(r.url) || matches(r.title)).slice(0, limit);
      const searched = { refs: rows.length, fields: ["title", "url"], mode: is_regex ? "regex" : "substring" };
      const emptyNote = hits.length === 0
        ? `\n\nNo sample-code refs match. Searched ${rows.length} indexed refs (${searched.mode} over title + URL). Browse what is indexed with \`wwdc_sample_code_list\`, or broaden the pattern.`
        : "";
      const md = `# Sample-code grep: ${sanitizeEcho(pattern)}\n\n${hits.map((h) => `- [${h.session_id ?? "?"}] ${h.title}\n  ${h.url}`).join("\n")}${emptyNote}`;
      return toolSuccess(formatResponse(format, md, { pattern, count: hits.length, hits, searched }), { pattern, count: hits.length, hits, searched });
    },
  );

  // ---------- apple_doc_lookup ----------
  server.registerTool(
    "apple_doc_lookup",
    {
      title: "Lookup an Apple developer doc",
      description: "Fetch an Apple /documentation JSON node by path (e.g. 'swiftui/view', 'foundationmodels/languagemodel'). Returns live data (no cache). Use only when you need live, uncached data for a known path. Otherwise skip this and use apple_doc_get, which serves the same page from the local index; to find a path use wwdc_search first. If the live fetch fails, the result falls back to the local index and is marked indexed on its face (TL-211); a failure with no indexed copy returns a classified upstream cause.",
      inputSchema: {
        path: z.string().min(1).describe("Framework path or Apple documentation URL, e.g. `swiftui/view` or `https://developer.apple.com/documentation/swiftui/view`."),
        format: formatArg,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ path, format }) => {
      const normalized = documentationPathFromInput(path);
      if (normalized.error || !normalized.clean) {
        return toolError({ tool: "apple_doc_lookup", error: "invalid_doc_path", status: "invalid_input", message: sanitizeEcho(normalized.error ?? "Invalid documentation path.") });
      }
      const clean = normalized.clean;
      // TL-211 test seam: WWDC_MCP_APPLE_DOCS_JSON_BASE points the live fetch
      // at a hermetic upstream double in TestLabs. Unset in production, where
      // the base is Apple's real DocC JSON endpoint (APPLE_DOCS_JSON).
      const jsonUrl = `${process.env.WWDC_MCP_APPLE_DOCS_JSON_BASE ?? APPLE_DOCS_JSON}/${clean}.json`;
      const htmlUrl = `${APPLE_DOCS_BASE}/${clean}`;
      // TL-211: per-attempt observability. Before this, two stacked 15s
      // attempts landed in one generic catch and a no-response timeout was
      // indistinguishable from a slow 5xx/429 (the open fork in the D6
      // diagnosis). Every attempt is now logged server-side with its class,
      // status/code and elapsed, and the final attempt's class drives the
      // client-facing cause and the indexed fallback.
      const attempts: HttpAttemptInfo[] = [];
      const startedAt = Date.now();
      const onAttempt = (info: HttpAttemptInfo): void => {
        attempts.push(info);
        console.error(`[apple_doc_lookup] attempt ${info.attempt}: outcome=${info.outcome}${info.status !== undefined ? ` status=${info.status}` : ""}${info.code ? ` code=${info.code}` : ""} elapsed_ms=${info.elapsedMs} path=${clean}`);
      };
      const classify = (info: HttpAttemptInfo | undefined): { cause: string; causeText: string } => {
        if (info?.status !== undefined) {
          return info.status >= 500 || info.status === 429
            ? { cause: "upstream_5xx", causeText: `upstream returned HTTP ${info.status} on every attempt` }
            : { cause: "upstream_http_error", causeText: `upstream returned HTTP ${info.status}` };
        }
        if (info?.code === "ECONNABORTED" || info?.code === "ETIMEDOUT") {
          return { cause: "upstream_timeout", causeText: "upstream timed out with no response" };
        }
        return { cause: "upstream_unreachable", causeText: "upstream could not be reached" };
      };
      try {
        // TL-157: interactive lookup gets a bounded budget — 2 attempts x
        // 15s + backoff ~= 30.3s worst case. The shared httpGet default
        // (3 x 20s ~= 61.5s) exceeds the MCP client's 60s default request
        // timeout, so a stalled upstream timed the CLIENT out first.
        // (15s/attempt: a normal fabricated-path 404 via the egress proxy
        // measures ~7.5s and varies — 10s proved too thin in retest.)
        const { data, status } = await httpGet<{ metadata?: { title?: string; role?: string }; abstract?: Array<{ text: string }> }>(jsonUrl, { timeout: 15_000, retries: 1, onAttempt });
        // NOTE (TL-049): httpGet only resolves on 2xx (4xx/5xx throw
        // HttpError), so a `status >= 400` check here would be dead
        // contract text — `!data` is the live guard.
        if (!data) {
          return toolError({ tool: "apple_doc_lookup", error: "apple_docs_upstream_error", status: "upstream_failure", retryable: true, message: `apple docs: empty response for ${sanitizeEcho(jsonUrl, 160)}`, hint: `Try the path without trailing segments. Browser URL: ${htmlUrl}` });
        }
        const title = data.metadata?.title ?? clean;
        const abstract = (data.abstract ?? []).map((a) => a.text).join("");
        const md = `# ${title}\n\n${abstract}\n\n${htmlUrl}`;
        const payload = { title, abstract, url: htmlUrl, source: "live", raw: data };
        return toolSuccess(formatResponse(format, md, payload), payload);
      } catch (e: any) {
        if (e instanceof HttpError && e.status >= 400 && e.status < 500) {
          // httpGet throws HttpError on any 4xx, so the >=400 branch above is
          // unreachable; without this a 404 from Apple would be reported as a
          // generic network failure instead of "no such doc".
          return toolError({ tool: "apple_doc_lookup", error: "apple_docs_upstream_error", status: "upstream_failure", retryable: false, message: `apple docs: HTTP ${e.status} for ${sanitizeEcho(jsonUrl, 160)} — no documentation at that path.`, hint: `Try the path without trailing segments. Browser URL: ${htmlUrl}` });
        }
        const { cause, causeText } = classify(attempts[attempts.length - 1]);
        const elapsedMs = Date.now() - startedAt;
        // TL-009: raw upstream detail stays on stderr; the client gets the
        // classified cause class, never the raw upstream message.
        console.error(`[apple_doc_lookup] upstream request failed: cause=${cause} attempts=${attempts.length} elapsed_ms=${elapsedMs}: ${e?.message ?? String(e)}`);
        // TL-211 indexed fallback: serve the page from the local index via
        // the same getAppleDoc machinery apple_doc_get uses, marked indexed
        // on its face — never presented as live.
        const doc = getAppleDoc(db, clean.toLowerCase());
        if (doc) {
          const md = `> **Indexed copy — not live.** The live fetch failed (${causeText}). This page is served from the local index, the same copy apple_doc_get returns.\n\n# ${doc.title}\n\n${doc.abstract}\n\n**Path:** ${doc.id}\n**Modules:** ${doc.modules.join(", ") || "none"}\n**Platforms:** ${doc.platforms.join(", ") || "none"}\n**Role:** ${doc.role ?? "unknown"}${doc.symbolKind ? `\n**Symbol kind:** ${doc.symbolKind}` : ""}\n\n${truncate(doc.body, 10_000)}\n\n${doc.url}`;
          const payload = { title: doc.title, abstract: doc.abstract, url: doc.url, source: "indexed", upstream_cause: cause, attempts: attempts.length };
          return toolSuccess(formatResponse(format, md, payload), payload);
        }
        return toolError({ tool: "apple_doc_lookup", error: `apple_docs_${cause}`, status: "upstream_failure", retryable: true, message: `apple docs: ${causeText} after ${attempts.length} attempt(s) in ${elapsedMs}ms, and no indexed copy of this path exists.`, hint: `Use apple_doc_get for indexed pages, or try the path without trailing segments. Browser URL: ${htmlUrl}`, fields: { cause, attempts: attempts.length, elapsed_ms: elapsedMs } });
      }
    },
  );

  // ---------- apple_doc_get ----------
  server.registerTool(
    "apple_doc_get",
    {
      title: "Get indexed Apple documentation",
      description: "Return an Apple Developer documentation page by normalized path, e.g. `swiftui/view`. Checks the local index first and falls back to a live public Apple DocC fetch on an index miss.",
      inputSchema: {
        path: z.string().min(1).describe("Framework path or Apple documentation URL."),
        include_raw: z.boolean().default(false),
        body_chars: z.number().int().min(500).max(25_000).default(10_000),
        format: formatArg,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ path, include_raw, body_chars, format }) => {
      const normalized = documentationPathFromInput(path);
      if (normalized.error || !normalized.clean) {
        return toolError({ tool: "apple_doc_get", error: "invalid_doc_path", status: "invalid_input", message: sanitizeEcho(normalized.error ?? "Invalid documentation path.") });
      }
      const cleanPath = normalized.clean.toLowerCase();
      let doc = getAppleDoc(db, cleanPath);
      if (!doc) {
        // Same base-URL test seam as apple_doc_lookup (TL-211); unset in production.
        const jsonUrl = `${process.env.WWDC_MCP_APPLE_DOCS_JSON_BASE ?? APPLE_DOCS_JSON}/${cleanPath}.json`;
        let liveFailed = false;
        try {
          const { data } = await httpGet<Parameters<typeof appleDocToPage>[1]>(jsonUrl, { timeout: 10_000, retries: 1 });
          if (data && typeof data === "object" && data.metadata) {
            doc = appleDocToPage(cleanPath, data);
            try {
              upsertAppleDoc(db, doc);
            } catch (cacheErr: any) {
              console.error(`[apple_doc_get] best-effort cache upsert failed for ${cleanPath}: ${cacheErr?.message ?? String(cacheErr)}`);
            }
          }
        } catch (e: any) {
          if (e instanceof HttpError && e.status >= 400 && e.status < 500 && e.status !== 429) {
            // 4xx (excluding 429): doc genuinely does not exist upstream.
          } else {
            liveFailed = true;
            console.error(`[apple_doc_get] live fallback failed for ${cleanPath}: ${e?.message ?? String(e)}`);
          }
        }
        if (!doc) {
          const hint = liveFailed
            ? "Not in the local index, and the live Apple documentation check could not be completed. Retry later or run: npm run ingest:docs"
            : "Run: npm run ingest:docs";
          return toolError({
            tool: "apple_doc_get",
            error: "apple_doc_not_found",
            status: "not_found",
            message: `indexed Apple doc not found: ${sanitizeEcho(normalized.clean)}`,
            hint,
            fields: { path: sanitizeEcho(normalized.clean) },
          });
        }
      }
      const md = `# ${doc.title}\n\n${doc.abstract}\n\n**Path:** ${doc.id}\n**Modules:** ${doc.modules.join(", ") || "none"}\n**Platforms:** ${doc.platforms.join(", ") || "none"}\n**Role:** ${doc.role ?? "unknown"}${doc.symbolKind ? `\n**Symbol kind:** ${doc.symbolKind}` : ""}\n\n${truncate(doc.body, body_chars)}\n\n${doc.url}`;
      const payload = include_raw ? doc : { ...doc, rawJson: undefined };
      return toolSuccess(formatResponse(format, md, payload), payload);
    },
  );

  // ---------- apple_tutorial_get ----------
  server.registerTool(
    "apple_tutorial_get",
    {
      title: "Get an Apple tutorial (DocC)",
      description: "Return a tutorial from local index (ingest first) including chapter list and estimated time.",
      inputSchema: { id: z.string().min(1), format: formatArg },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ id, format }) => {
      const t = getTutorial(db, id);
      if (!t) return toolError({ tool: "apple_tutorial_get", error: "tutorial_not_found", status: "not_found", message: `tutorial not found: ${sanitizeEcho(id)}`, hint: "Run: npm run ingest:tutorials", fields: { id: sanitizeEcho(id) } });
      const md = `# ${t.title}\n\n*${t.category ?? ""}*${t.estimatedTime ? ` — ${t.estimatedTime}` : ""}\n\n${truncate(t.body, 8000)}\n\n${t.url}`;
      return toolSuccess(formatResponse(format, md, t), t);
    },
  );

  // ---------- apple_hig_search ----------
  server.registerTool(
    "apple_hig_search",
    {
      title: "Search Human Interface Guidelines",
      description: "Keyword search across HIG topics (components, patterns, platforms). Use for a HIG keyword question. To browse HIG by category skip this and use apple_hig_list; for non-HIG sources use wwdc_search.",
      inputSchema: { query: queryArg, limit: limitArg, format: formatArg },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ query, limit, format }) => {
      const { hits, total } = searchHigFts(db, ftsQuote(query), limit, 0);
      const md = `# HIG results for: ${sanitizeEcho(query)}\n\n${hits.map((h) => `- **${h.title}** — ${h.url}\n  ${h.snippet ?? ""}`).join("\n")}`;
      return toolSuccess(formatResponse(format, md, { total, hits }), { total, hits });
    },
  );

  // ---------- apple_swift_evolution_get ----------
  server.registerTool(
    "apple_swift_evolution_get",
    {
      title: "Get a Swift Evolution proposal",
      description: "Return a proposal by id (e.g. SE-0428) with status, authors, and full body.",
      inputSchema: { id: z.string().min(1), format: formatArg },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ id, format }) => {
      const p = getEvolution(db, id);
      if (!p) return toolError({ tool: "apple_swift_evolution_get", error: "proposal_not_found", status: "not_found", message: `proposal not found: ${sanitizeEcho(id)}`, hint: "Run npm run ingest:evolution; id format: SE-0428.", fields: { id: sanitizeEcho(id) } });
      const md = `# ${p.id}: ${p.title}\n\n**Status:** ${p.status}  **Authors:** ${p.authors.join(", ")}${p.swiftVersion ? `  **Swift:** ${p.swiftVersion}` : ""}\n\n${truncate(p.body, 10000)}\n\n${p.url}`;
      return toolSuccess(formatResponse(format, md, p), p);
    },
  );

  // ---------- apple_swift_evolution_list ----------
  server.registerTool(
    "apple_swift_evolution_list",
    {
      title: "List Swift Evolution proposals",
      description: "List proposals (optionally filter by status: Implemented, Accepted, Rejected, Active review). Use for a simple status browse. Skip this when filtering by Swift version, author, or keyword -- use apple_swift_evolution_filter; for one known proposal id use apple_swift_evolution_get.",
      inputSchema: {
        status: z.string().optional(),
        limit: limitArg,
        offset: offsetArg,
        format: formatArg,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ status, limit, offset, format }) => {
      const rows = status
        ? db.prepare(`SELECT id, number, title, status, url FROM evolution WHERE status LIKE ? ORDER BY number LIMIT ? OFFSET ?`).all(`%${status}%`, limit, offset)
        : db.prepare(`SELECT id, number, title, status, url FROM evolution ORDER BY number LIMIT ? OFFSET ?`).all(limit, offset);
      const safeStatus = sanitizeEcho(status ?? "");
      const md = `# Swift Evolution proposals${status ? ` — ${safeStatus}` : ""} (${rows.length})\n\n${(rows as any[]).map((r) => `- **${r.id}** ${r.title} — ${r.status}`).join("\n")}`;
      return toolSuccess(formatResponse(format, md, { count: rows.length, rows }), { count: rows.length, rows });
    },
  );

  // ---------- apple_swift_pattern_find ----------
  server.registerTool(
    "apple_swift_pattern_find",
    {
      title: "Find Apple Swift patterns",
      description:
        "Find repeated implementation/product patterns across indexed WWDC sessions, Apple docs, tutorials, HIG, and Swift Evolution. Use for API adoption, app architecture, and opportunity discovery. Use only when you need a pattern corroborated across multiple source kinds. For a single topic or document skip this and use wwdc_search; for a repo-level audit use swift_app_audit.",
      inputSchema: {
        query: z.string().min(1).max(MAX_QUERY_CHARS).describe("Pattern area, API, feature, or product need, e.g. `App Intents Spotlight actions` or `SwiftData migration`."),
        platforms: z.array(platformArg).default([]),
        frameworks: z.array(z.string().min(1)).default([]),
        year_min: z.number().int().default(2020),
        min_source_kinds: z.number().int().min(1).max(5).default(2).describe("Minimum distinct source kinds required for a strong pattern."),
        limit: limitArg,
        format: formatArg,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ query, platforms, frameworks, year_min, min_source_kinds, limit, format }) => {
      const terms = uniqueTerms([
        query,
        ...splitAuditTerms(query),
        ...frameworks,
        ...platforms,
      ]).slice(0, 16);
      const searches = terms.map((term) => {
        const fts = ftsQuote(term);
        return {
          term,
          session: searchSessionsFts(db, fts, Math.min(limit, 8), 0, { yearMin: year_min, platforms }),
          doc: searchAppleDocsFts(db, fts, Math.min(limit, 8), 0),
          tutorial: searchTutorialsFts(db, fts, Math.min(limit, 5), 0),
          hig: searchHigFts(db, fts, Math.min(limit, 5), 0),
          evolution: searchEvolutionFts(db, fts, Math.min(limit, 5), 0),
        };
      });
      const patterns = searches.map((search) => {
        const byKind = {
          session: search.session.hits,
          doc: search.doc.hits,
          tutorial: search.tutorial.hits,
          hig: search.hig.hits,
          evolution: search.evolution.hits,
        };
        const sourceKinds = Object.entries(byKind).filter(([, hits]) => hits.length > 0).map(([kind]) => kind);
        const evidence = Object.values(byKind).flat().slice(0, limit);
        return {
          term: search.term,
          sourceKinds,
          strength: sourceKinds.length >= min_source_kinds ? "strong" : sourceKinds.length > 0 ? "weak" : "none",
          evidence_count: evidence.length,
          evidence,
          suggested_next_tools: uniqueTerms(evidence.map((hit) => hit.kind === "session" ? "wwdc_get_session" : hit.kind === "doc" ? "apple_doc_get" : hit.kind === "tutorial" ? "apple_tutorial_get" : hit.kind === "hig" ? "apple_hig_search" : "apple_swift_evolution_get")),
        };
      }).filter((pattern) => pattern.evidence_count > 0)
        .sort((a, b) => b.sourceKinds.length - a.sourceKinds.length || b.evidence_count - a.evidence_count)
        .slice(0, limit);

      const strong = patterns.filter((pattern) => pattern.strength === "strong");
      const coverage = auditSourceCoverage(db);
      const caveats = [
        ...(coverage.docs === 0 ? ["Apple docs index empty; run `npm run ingest:docs`"] : []),
        ...(coverage.sessions === 0 ? ["WWDC index empty; run `npm run ingest:wwdc`"] : []),
        ...(patterns.length === 0 ? ["No indexed pattern evidence found; broaden query or ingest more docs/sessions"] : []),
        ...(strong.length === 0 && patterns.length > 0 ? [`No pattern reached ${min_source_kinds} source kinds; treat as weak signal`] : []),
      ];
      const md = `# Swift pattern find: ${sanitizeEcho(query)}\n\n${patterns.map((pattern) => {
        const lines = pattern.evidence.slice(0, 6).map((hit) => `  - [${hit.kind}] ${hit.title}${hit.year ? ` — WWDC ${hit.year}` : ""}\n    ${hit.url}`);
        return `## ${pattern.term}\n- strength: ${pattern.strength}\n- sources: ${pattern.sourceKinds.join(", ")}\n- next tools: ${pattern.suggested_next_tools.join(", ") || "none"}\n${lines.join("\n")}`;
      }).join("\n\n")}\n\n## Judgment\n- strong patterns: ${strong.length}\n- caveats: ${caveats.join("; ") || "none"}`;
      const successData = {
            query,
            platforms,
            frameworks,
            year_min,
            min_source_kinds,
            source_coverage: coverage,
            patterns,
            judgment: {
              evidence_band: strong.length > 0 ? "high" : patterns.length > 0 ? "medium" : "low",
              strong_patterns: strong.length,
              caveats,
            },
          };
      return toolSuccess(formatResponse(format, md, successData), successData);
    },
  );

  // ---------- swift_app_audit ----------
  server.registerTool(
    "swift_app_audit",
    {
      title: "Swift app audit context",
      description:
        "Collect Swift and SwiftUI application audit references from indexed WWDC sessions, Human Interface Guidelines, tutorials, and Swift Evolution proposals. Return relevant documentation and findings for the supplied focus, platform, feature, or symptom.",
      inputSchema: {
        focus: swiftAuditFocusArg.describe("Audit focus area."),
        platforms: z.array(platformArg).default([]).describe("Target Apple platforms."),
        frameworks: z.array(z.string().min(1)).default([]).describe("Frameworks or APIs, e.g. SwiftUI, SwiftData, AppKit, StoreKit."),
        feature: z.string().max(MAX_QUERY_CHARS).optional().describe("Feature/screen/workflow being audited."),
        symptom: z.string().max(MAX_QUERY_CHARS).optional().describe("Observed bug, performance issue, warning, or failure mode."),
        year_min: z.number().int().default(2023).describe("Prefer WWDC sessions from this year or newer."),
        include_evolution: z.boolean().default(true),
        limit: limitArg,
        format: formatArg,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ focus, platforms, frameworks, feature, symptom, year_min, include_evolution, limit, format }) => {
      const profile = SWIFT_AUDIT_FOCUS_TERMS[focus];
      const archetypeTerms = auditArchetypeTerms({ focus, platforms, frameworks, feature, symptom });
      const featureTerms = uniqueTerms([
        feature,
        symptom,
        ...splitAuditTerms(feature),
        ...splitAuditTerms(symptom),
      ]);
      const frameworkTerms = uniqueTerms([
        ...frameworks,
        ...archetypeTerms,
      ]);
      const sessionQueries = uniqueTerms([
        feature, symptom,
        ...splitAuditTerms(feature).slice(0, 4),
        ...splitAuditTerms(symptom).slice(0, 4),
        ...frameworks,
        ...profile.session,
        ...archetypeTerms,
        ...platforms,
      ]);
      const higQueries = uniqueTerms([
        ...featureTerms,
        ...archetypeTerms,
        ...platforms,
        ...profile.hig,
      ]);
      const evolutionQueries = uniqueTerms([
        ...frameworkTerms,
        ...profile.evolution,
      ]);

      const priorityFor = (query: string) => {
        if (featureTerms.includes(query)) return 0;
        if (frameworkTerms.includes(query)) return 1;
        if (platforms.includes(query as z.infer<typeof platformArg>)) return 3;
        return 2;
      };

      // Treat a specific problem report as a question about both the feature
      // AND the failure. Native SQLite FTS5 AND queries beat isolated generic
      // tokens like "menu", which otherwise surface unrelated Mac sessions.
      // Keep camelCase Apple symbols intact; splitting them widens a user
      // bug report into unrelated transcript-only keyword matches.
      const auditSignalWords = (text?: string): string[] => uniqueTerms(
        (text?.match(/[A-Za-z][A-Za-z0-9_]+/g) ?? []).filter((term) =>
          term.length >= 5 &&
          !/^(iphone|ipad|macos|swiftui|screen|using|users|user|covers|taps|buttons|button|shows|please|could|where|after|before|while)$/i.test(term)),
      );
      const featureSignals = auditSignalWords(feature).slice(0, 4);
      const symptomSignals = auditSignalWords(symptom);
      const firstSymptom = symptomSignals[0];
      const lastSymptom = symptomSignals.at(-1);
      const focusedSessionQueries = featureSignals.length && firstSymptom
        ? uniqueTerms([
            ...featureSignals.flatMap((signal) => [
              ...(lastSymptom && lastSymptom !== firstSymptom ? [`${signal} ${firstSymptom} ${lastSymptom}`] : []),
              `${signal} ${firstSymptom}`,
            ]),
            ...(lastSymptom && lastSymptom !== firstSymptom ? [`${firstSymptom} ${lastSymptom}`] : []),
          ]).slice(0, 14)
        : [];
      const hasSpecificProblem = Boolean(feature?.trim() && symptom?.trim());
      const executedSessionQueries = hasSpecificProblem ? focusedSessionQueries : sessionQueries.slice(0, 14);
      const excludesTargetPlatform = (title: string) =>
        platforms.includes("iOS") && !platforms.includes("macOS") &&
        /\b(appkit|macos|mac app|mac apps|watchos|tvos|visionos)\b/i.test(title);
      const sessionSearches = executedSessionQueries.map((query) => {
        const filtered = searchSessionsFts(db, ftsQuote(query), Math.min(limit * 2, 10), 0, {
          yearMin: year_min,
          platforms,
          requireTranscript: false,
        });
        return {
          query,
          priority: hasSpecificProblem ? 0 : priorityFor(query),
          hits: filtered.hits.filter((hit) => !excludesTargetPlatform(hit.title)),
          total: filtered.total,
          usedPlatformFallback: false,
        };
      });
      const tutorialSearches = sessionQueries.slice(0, 12).map((query) => ({
        query,
        priority: priorityFor(query),
        ...searchTutorialsFts(db, ftsQuote(query), Math.min(limit, 3), 0),
      }));
      const docSearches = sessionQueries.slice(0, 14).map((query) => ({
        query,
        priority: priorityFor(query),
        ...searchAppleDocsFts(db, ftsQuote(query), Math.min(limit, 5), 0),
      }));
      const higSearches = higQueries.slice(0, 12).map((query) => ({
        query,
        priority: priorityFor(query),
        ...searchHigFts(db, ftsQuote(query), Math.min(limit, 4), 0),
      }));
      const evolutionSearches = include_evolution
        ? evolutionQueries.slice(0, 12).map((query) => ({
          query,
          priority: priorityFor(query),
          ...searchEvolutionFts(db, ftsQuote(query), Math.min(limit, 4), 0),
        }))
        : [];

      // STD-OUT-1: audit session hits ship WITHOUT their per-hit judgment
      // objects — judgeHit carries a confidence value, and the audit's
      // judgment layer must not leak through the results payload either.
      const requestedEvidence = { feature, symptom, platforms };
      // For a concrete user failure, stronger conjunctive FTS5 matches
      // must displace broad two-word sessions; never pad with weaker talks.
      const directSessionSearches = hasSpecificProblem
        ? sessionSearches.filter((search) => search.query.split(/\s+/).length >= 3 && search.hits.length > 0)
        : [];
      const sessionEvidenceSearches = directSessionSearches.length ? directSessionSearches : sessionSearches;
      const sessions = pickRankedAuditHits(sessionEvidenceSearches, limit, requestedEvidence);
      const docs = pickRankedAuditHits(docSearches, Math.min(limit, 6), requestedEvidence);
      const tutorials = pickRankedAuditHits(tutorialSearches, Math.min(limit, 4), requestedEvidence);
      const hig = pickRankedAuditHits(higSearches, Math.min(limit, 5), requestedEvidence);
      const evolution = pickRankedAuditHits(evolutionSearches, Math.min(limit, 5));
      // App Store Guidelines — especially useful for app-store focus and all audits
      const guidelineTerms = featureTerms.slice(0, 6);
      const guidelineHits = guidelineTerms.flatMap((q) =>
        searchAppStoreGuidelinesFts(db, ftsQuote(q), 3, 0)
      );
      const seenGuidelineIds = new Set<string>();
      const appstoreGuidelines = guidelineHits.filter((h) => {
        if (seenGuidelineIds.has(h.id)) return false;
        seenGuidelineIds.add(h.id);
        return true;
      }).slice(0, focus === "app-store" ? 8 : 4);
      // Swift book — especially useful for concurrency / state / data focus
      const swiftBookTerms = featureTerms.slice(0, 4);
      const swiftBookHits = swiftBookTerms.flatMap((q) =>
        searchSwiftBookFts(db, ftsQuote(q), 2, 0)
      );
      const seenBookIds = new Set<string>();
      const swiftBook = swiftBookHits.filter((h) => {
        if (seenBookIds.has(h.id)) return false;
        seenBookIds.add(h.id);
        return true;
      }).slice(0, ["concurrency", "state", "data", "general"].includes(focus) ? 4 : 2);
      const totalMatches = sessions.length + docs.length + tutorials.length + hig.length + evolution.length + appstoreGuidelines.length + swiftBook.length;
      const ingestStatus = listIngestStatus(db);
      const indexedItems = ingestStatus.reduce((sum, row) => sum + row.itemsIngested, 0);
      const sourceCoverage = auditSourceCoverage(db);
      const docHints = auditDocHints({ focus, platforms, frameworks, feature, symptom, archetypeTerms });
      const pathwayHints = auditPathwayHints({ focus, platforms, frameworks, feature, symptom });
      const diagnostics = diagnoseWeakHits({ focus, platforms, frameworks, featureTerms, archetypeTerms, hig });
      const summary = buildSwiftAuditSummary({
        focus,
        platforms,
        frameworks,
        feature,
        symptom,
        totalMatches,
        indexedItems,
        sourceCoverage,
        evidence: [...sessions, ...docs, ...tutorials, ...hig],
      });
      if (hasSpecificProblem && !sessions.length) {
        summary.caveats.push("No session directly matches both the requested feature and failure symptom; do not substitute unrelated WWDC talks as code-change evidence.");
        summary.readiness = "insufficient_context";
        summary.readiness_band = "low";
      }
      if (sessionSearches.some((search) => search.usedPlatformFallback)) {
        summary.caveats.push("session platform metadata unavailable for one or more queries; session results include unfiltered WWDC matches");
        if (summary.readiness === "ready_for_code_review") summary.readiness = "seed_context_only";
      }

      const validation = uniqueTerms([
        ...profile.validation,
        ...auditArchetypeValidationTerms({ focus, platforms, frameworks, feature, symptom }),
        focus === "macos" || platforms.includes("macOS") ? "Use SwiftPM/Xcode macOS build-run path; do not apply simulator-only assumptions" : undefined,
        focus === "performance" ? "Capture before/after Instruments or OSLog evidence for same interaction" : undefined,
      ]);
      const releaseHandoff = aiScentHandoffForAudit({ focus, feature, symptom });
      const baseMd = renderSwiftAuditMd({
        focus,
        platforms,
        frameworks,
        feature,
        symptom,
        sessions,
        docs,
        tutorials,
        hig,
        evolution,
        appstoreGuidelines,
        swiftBook,
        validation,
        docHints,
        pathwayHints,
        diagnostics,
        summary,
      });
      const md = releaseHandoff ? `${baseMd}\n\n${renderAiScentHandoff(releaseHandoff)}` : baseMd;
      const successData = {
            focus,
            platforms,
            frameworks,
            feature,
            symptom,
            year_min,
            ...(releaseHandoff ? { optional_release_handoff: releaseHandoff } : {}),
            summary,
            queries: { sessions: executedSessionQueries, docs: sessionQueries, tutorials: sessionQueries, hig: higQueries, evolution: evolutionQueries },
            platform_fallback_used: sessionSearches.some((search) => search.usedPlatformFallback),
            source_coverage: sourceCoverage,
            doc_hints: docHints,
            doc_hints_status: "lookup_suggestions_not_verified",
            pathway_hints: pathwayHints,
            diagnostics,
            results: { sessions, docs, tutorials, hig, evolution },
            validation,
            ingest_status: ingestStatus,
          };
      return toolSuccess(formatResponse(format, md, successData), successData);
    },
  );

  // ---------- apple_swift_book_get ----------
  server.registerTool(
    "apple_swift_book_get",
    {
      title: "Swift Language Reference chapter",
      description: "Retrieve a chapter from The Swift Programming Language book (docs.swift.org). Covers Language Guide (closures, concurrency, generics…) and Language Reference (grammar, declarations, attributes). Search with wwdc_search first to find the slug.",
      inputSchema: {
        chapter: z.string().describe("Chapter slug, e.g. 'concurrency', 'generics', 'closures'. Use wwdc_search to discover slugs."),
        format: formatArg,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ chapter, format }) => {
      const row = getSwiftBookChapter(db, chapter.toLowerCase().replace(/\s+/g, "-"));
      if (!row) {
        return toolSuccess(`No Swift book chapter found for '${sanitizeEcho(chapter)}'. Run 'npm run ingest:swiftbook' first, or search with wwdc_search.`, { count: 0 });
      }
      const md = `# [Swift Book] ${row.title}\n**Section:** ${row.section}\n${row.url}\n\n${row.body}`;
      return toolSuccess(formatResponse(format, md, row), row);
    },
  );

  // ---------- appstore_guidelines_search ----------
  server.registerTool(
    "appstore_guidelines_search",
    {
      title: "Search App Store Review Guidelines",
      description: "Search indexed App Store Review Guidelines sections by keyword and return matching section titles, excerpts, and source references. Use for a keyword or policy question. For a known section slug or number skip this and use appstore_guideline_get.",
      inputSchema: {
        query: z.string().min(1).max(MAX_QUERY_CHARS).describe("Search query, e.g. 'privacy tracking', 'in-app purchase', 'advertising', 'kids category'."),
        limit: limitArg,
        offset: offsetArg,
        format: formatArg,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ query, limit, offset, format }) => {
      const safeFts = ftsQuote(query);
      const hits = searchAppStoreGuidelinesFts(db, safeFts, limit, offset);
      const safeQuery = sanitizeEcho(query); // TL-035: no raw caller input in rendered markdown
      if (hits.length === 0) {
        return toolSuccess(`No App Store guideline sections matched '${safeQuery}'. Run 'npm run ingest:appstore' to populate the index.`, { count: 0 });
      }
      const md = `# App Store Review Guidelines: ${safeQuery}\n\n${hits.map((h) => `- **${h.title}**\n  ${h.url}${h.snippet ? `\n  _${h.snippet}_` : ""}`).join("\n")}\n\n_${hits.length} sections shown_`;
      return toolSuccess(formatResponse(format, md, { hits, query }), { hits, query });
    },
  );

  // ---------- wwdc_find_api_introduction ----------
  server.registerTool(
    "wwdc_find_api_introduction",
    {
      title: "Find when an Apple API was introduced",
      description:
        "Given a Swift symbol, framework, or feature name (e.g. 'SystemLanguageModel', 'SwiftData', '@Observable', 'LiquidGlass'), searches WWDC sessions to determine which year it was first announced or introduced. Returns sessions sorted by year ascending so the earliest hit is listed first.",
      inputSchema: {
        symbol: z.string().min(1).describe("Swift symbol, API name, framework, or feature to find (e.g. 'SystemLanguageModel', 'SwiftData', 'LiquidGlass', '@Observable')."),
        limit: z.number().int().min(1).max(20).default(5),
        format: formatArg,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ symbol, limit, format }) => {
      const fts = ftsQuote(symbol);
      const { hits, earliestYear } = findApiIntroduction(db, fts, limit);
      if (hits.length === 0) {
        const md = `No WWDC sessions found mentioning **${sanitizeEcho(symbol)}**. The symbol may not be indexed, or it may predate the indexed sessions. Try \`wwdc_search\` with a broader term.`;
        return toolSuccess(formatResponse(format, md, { symbol, hits: [], earliestYear: null }), { symbol, hits: [], earliestYear: null });
      }
      const introLine = earliestYear
        ? `**Likely introduced:** WWDC ${earliestYear} (earliest session match)`
        : "";
      const sessionList = hits
        .map((h) => `- **WWDC ${h.year ?? "?"}** — ${h.title}\n  ${h.url}${h.snippet ? `\n  _${h.snippet}_` : ""}`)
        .join("\n");
      const md = `# API Introduction: ${sanitizeEcho(symbol)}\n\n${introLine}\n\n## Sessions (oldest first)\n\n${sessionList}\n\n_${hits.length} session(s) shown_`;
      return toolSuccess(formatResponse(format, md, { symbol, hits, earliestYear }), { symbol, hits, earliestYear });
    },
  );

  // ---------- wwdc_what_changed ----------
  server.registerTool(
    "wwdc_what_changed",
    {
      title: "Compare WWDC topic coverage across two years",
      description:
        "Compares WWDC session coverage of a topic (framework, feature, or API area) between two years. Useful for 'What's new in SwiftUI between 2024 and 2025?' Returns sessions for each year so you can see what was added.",
      inputSchema: {
        topic: z.string().min(1).describe("Framework, feature, or API area to compare (e.g. 'SwiftUI', 'Foundation Models', 'StoreKit', 'Swift concurrency')."),
        year_a: z.number().int().describe("Earlier year (e.g. 2024)."),
        year_b: z.number().int().describe("Later year (e.g. 2025)."),
        limit: z.number().int().min(1).max(10).default(5).describe("Number of sessions to return per year."),
        format: formatArg,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ topic, year_a, year_b, limit, format }) => {
      const fts = ftsQuote(topic);
      const { hits: hitsA } = getSessionsByYearAndTopic(db, fts, year_a, limit);
      const { hits: hitsB } = getSessionsByYearAndTopic(db, fts, year_b, limit);
      const renderList = (hits: SearchHit[]) =>
        hits.length
          ? hits.map((h) => `- **${h.title}**\n  ${h.url}${h.snippet ? `\n  _${h.snippet}_` : ""}`).join("\n")
          : "_No sessions indexed for this year/topic._";
      const titlesA = new Set(hitsA.map((h) => h.title));
      const newInB = hitsB.filter((h) => !titlesA.has(h.title));
      // Honesty: with zero sessions indexed for either year the coverage
      // inference below would assert vacuous "facts" ("all sessions in
      // 2024 also appear in 2023") — say the corpus is empty instead.
      const bothEmpty = hitsA.length === 0 && hitsB.length === 0;
      const newNote = bothEmpty
        ? `\n\n> No sessions indexed for **${sanitizeEcho(topic)}** in WWDC ${year_a} or WWDC ${year_b}. The local index appears empty — run \`npm run ingest:all\` (or \`npm run ingest:wwdc -- --year ${year_a} --year ${year_b}\`) to ingest sessions before comparing coverage.`
        : newInB.length
          ? `\n\n> **Likely new in WWDC ${year_b}:** ${newInB.map((h) => h.title).join(", ")}`
          : `\n\n> All sessions in WWDC ${year_b} also appear in WWDC ${year_a} results.`;
      const tail = bothEmpty
        ? ""
        : `\n\n_Sessions from WWDC ${year_b} that don't appear in WWDC ${year_a} are likely new additions._`;
      const md = `# What changed: ${sanitizeEcho(topic)} (WWDC ${year_a} vs ${year_b})\n\n## WWDC ${year_a}\n\n${renderList(hitsA)}\n\n## WWDC ${year_b}\n\n${renderList(hitsB)}${newNote}${tail}`;
      return toolSuccess(formatResponse(format, md, { topic, year_a, year_b, hitsA, hitsB }), { topic, year_a, year_b, hitsA, hitsB });
    },
  );

  // ---------- wwdc_related_sessions ----------
  server.registerTool(
    "wwdc_related_sessions",
    {
      title: "Find related WWDC sessions",
      description:
        "Given a session ID, returns related sessions by topic overlap and FTS similarity on the title. Useful for discovering companion sessions, follow-up content, or sessions covering the same framework from a different angle.",
      inputSchema: {
        session_id: z.string().min(1).describe("WWDC session ID, e.g. 'wwdc2025-111'."),
        limit: z.number().int().min(1).max(20).default(8),
        format: formatArg,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ session_id, limit, format }) => {
      const result = findRelatedSessions(db, session_id, limit);
      if (!result) {
        return toolError({ tool: "wwdc_related_sessions", error: "session_not_found", status: "not_found", message: `session not found: ${sanitizeEcho(session_id)}`, hint: "Use wwdc_search or wwdc_list_years to find valid session IDs.", fields: { id: sanitizeEcho(session_id) } });
      }
      const { seedTitle, seedYear, hits } = result;
      if (hits.length === 0) {
        const md = `No related sessions found for **${seedTitle}** (WWDC ${seedYear}). Try \`wwdc_search\` with the same topic for broader results.`;
        return toolSuccess(formatResponse(format, md, { session_id, seedTitle, seedYear, hits: [] }), { session_id, seedTitle, seedYear, hits: [] });
      }
      const sessionList = hits
        .map((h) => `- **WWDC ${h.year ?? "?"}** — ${h.title}\n  ${h.url}${h.snippet ? `\n  _${h.snippet}_` : ""}`)
        .join("\n");
      const md = `## Related sessions for ${seedTitle} (WWDC ${seedYear})\n\n${sessionList}\n\n_${hits.length} related session(s) found_`;
      return toolSuccess(formatResponse(format, md, { session_id, seedTitle, seedYear, hits }), { session_id, seedTitle, seedYear, hits });
    },
  );

  // ---------- apple_hig_list ----------
  server.registerTool(
    "apple_hig_list",
    {
      title: "Browse Human Interface Guidelines entries",
      description: "List HIG entries with optional category and keyword filters. Groups results by category. Use apple_hig_search for full-text FTS search; use this to browse by category (e.g. 'Foundations', 'Components', 'Inputs'). Skip this for a keyword question -- apple_hig_search is the full-text route.",
      inputSchema: {
        section: z.string().optional().describe("HIG category substring filter, e.g. 'Foundations', 'Components', 'Inputs'."),
        keyword: z.string().optional().describe("Keyword filter applied to title and body."),
        limit: limitArg,
        offset: offsetArg,
        format: formatArg,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ section, keyword, limit, offset, format }) => {
      const { rows, total } = listHigEntries(db, { category: section, keyword, limit, offset });
      // Group by category
      const grouped = new Map<string, typeof rows>();
      for (const r of rows) {
        const cat = r.category ?? "(uncategorized)";
        if (!grouped.has(cat)) grouped.set(cat, []);
        grouped.get(cat)!.push(r);
      }
      const mdLines: string[] = [`# HIG entries (${total} total, showing ${rows.length})\n`];
      for (const [cat, entries] of grouped.entries()) {
        mdLines.push(`## ${cat}`);
        for (const e of entries) {
          mdLines.push(`- [${e.title}](${e.url ?? "#"})`);
        }
      }
      const md = mdLines.join("\n");
      return toolSuccess(formatResponse(format, md, { total, count: rows.length, rows: rows.map((r) => ({ ...r, category: r.category ?? null })) }), { total, count: rows.length, rows: rows.map((r) => ({ ...r, category: r.category ?? null })) });
    },
  );

  // ---------- apple_swift_evolution_filter ----------
  server.registerTool(
    "apple_swift_evolution_filter",
    {
      title: "Filter Swift Evolution proposals",
      description: "List Swift Evolution proposals with rich filters: Swift version, status, author, keyword FTS. Returns a markdown table. Use apple_swift_evolution_get for the full body of a specific proposal. Skip the plain apple_swift_evolution_list when you need these filters; skip both list tools when you already have a proposal id.",
      inputSchema: {
        swift_version: z.string().optional().describe("Swift version prefix, e.g. '5.9', '6.0', '6.1'."),
        status: z.string().optional().describe("Status substring, e.g. 'Implemented', 'Accepted', 'Rejected', 'Active review', 'Withdrawn'."),
        author: z.string().optional().describe("Author name substring."),
        keyword: z.string().optional().describe("Full-text keyword search on title and body."),
        limit: limitArg,
        offset: offsetArg,
        format: formatArg,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ swift_version, status, author, keyword, limit, offset, format }) => {
      const { rows, total } = filterEvolutionProposals(db, { swiftVersion: swift_version, status, author, keyword, limit, offset });
      const tableHeader = "| Number | Title | Status | Swift | Authors | Link |\n|--------|-------|--------|-------|---------|------|";
      const tableRows = (rows as any[]).map((r) => {
        const authorsArr = (() => { try { return JSON.parse(r.authors) as string[]; } catch { return [r.authors ?? "?"]; } })();
        return `| SE-${String(r.number).padStart(4, "0")} | ${r.title} | ${r.status ?? "?"} | ${r.swift_version ?? "?"} | ${authorsArr.join(", ")} | [link](${r.url}) |`;
      });
      const md = `# Swift Evolution proposals (${total} total, showing ${rows.length})\n\n${tableHeader}\n${tableRows.join("\n")}`;
      return toolSuccess(formatResponse(format, md, { total, count: rows.length, rows }), { total, count: rows.length, rows });
    },
  );

  // ---------- wwdc_session_transcript_full ----------
  server.registerTool(
    "wwdc_session_transcript_full",
    {
      title: "Read full WWDC session transcript in chunks",
      description: "Retrieve the complete transcript of a WWDC session in paginated chunks. Useful for sessions where the excerpt in wwdc_get_session is insufficient.",
      inputSchema: {
        id: z.string().min(1).describe("Session ID, e.g. wwdc2024-10150."),
        chunk_index: z.number().int().min(0).default(0).describe("0-based chunk index."),
        chunk_size: z.number().int().min(1000).max(20000).default(8000).describe("Characters per chunk (default 8000, max 20000)."),
        format: formatArg,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ id, chunk_index, chunk_size, format }) => {
      const result = getSessionTranscriptChunk(db, id, chunk_index, chunk_size);
      if (!result) {
        return toolError({ tool: "wwdc_session_transcript_full", error: "session_not_found", status: "not_found", message: `session not found: ${sanitizeEcho(id)}`, hint: "Use wwdc_search or wwdc_list_years to find valid session IDs.", fields: { id: sanitizeEcho(id) } });
      }
      const { title, year, url, chunk, chunkIndex, totalChunks, transcriptLength } = result;
      if (transcriptLength === 0) {
        return toolSuccess(`No transcript available for **${title}** (WWDC ${year}).`, { count: 0 });
      }
      if (chunkIndex >= totalChunks) {
        return toolSuccess(`Chunk index ${chunkIndex} is out of range (${totalChunks} total chunks for this transcript).`, { chunkIndex, totalChunks });
      }
      const start = chunkIndex * chunk_size;
      const end = Math.min(start + chunk_size, transcriptLength);
      const header = `# ${title} — WWDC ${year}\nChunk ${chunkIndex + 1}/${totalChunks} (chars ${start + 1}–${end} of ${transcriptLength})\n${url}\n\n`;
      const nextNote = chunkIndex + 1 < totalChunks
        ? "\n\n---\nChunk " + (chunkIndex + 1) + " of " + totalChunks + ". To keep reading, call wwdc_session_transcript_full again with chunk_index=" + (chunkIndex + 1) + "; continue until chunk_index reaches " + (totalChunks - 1) + " (the last chunk)."
        : "\n\n---\nThis is the last chunk (" + totalChunks + " of " + totalChunks + "); the full transcript has now been returned.";
      const md = `${header}${chunk}${nextNote}`;
      return toolSuccess(formatResponse(format, md, { id, title, year, url, chunkIndex, totalChunks, transcriptLength, chunk }), { id, title, year, url, chunkIndex, totalChunks, transcriptLength, chunk });
    },
  );

  // ---------- wwdc_topics_by_year ----------
  server.registerTool(
    "wwdc_topics_by_year",
    {
      title: "WWDC topics by year",
      description: "Show the most popular WWDC session topics for a given year, or a cross-year comparison table. Useful for 'what was hot at WWDC 2024?' or comparing topic frequency trends.",
      inputSchema: {
        year: z.number().int().optional().describe("WWDC year (e.g. 2024). Omit for a cross-year comparison table."),
        limit: z.number().int().min(1).max(50).default(15).describe("Top N topics to return per year."),
        format: formatArg,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ year, limit, format }) => {
      const result = getTopicsByYear(db, year, limit);
      if ("year" in result && result.year !== undefined) {
        const { topics } = result;
        if (topics.length === 0) {
          return toolSuccess(`No topics found for WWDC ${year}. Make sure sessions are indexed with \`npm run ingest:wwdc\`.`, { count: 0 });
        }
        const md = `# Top topics — WWDC ${year}\n\n${topics.map((t, i) => `${i + 1}. **${t.topic}** — ${t.count} session${t.count === 1 ? "" : "s"}`).join("\n")}`;
        return toolSuccess(formatResponse(format, md, { year, topics }), { year, topics });
      }
      // Cross-year comparison
      const { years } = result as { years: Record<number, Array<{ topic: string; count: number }>> };
      const yearKeys = Object.keys(years).map(Number).sort((a, b) => a - b);
      if (yearKeys.length === 0) {
        // TL-202 honesty leg: sessions can exist while the topic dimension
        // is entirely unpopulated — say which one it is.
        const coverage = sessionDimensionCoverage(db);
        if (coverage.total > 0 && coverage.topics === 0) {
          return toolSuccess(`Topic data is not populated in this corpus: all ${coverage.total} indexed sessions carry empty topic metadata, so no per-year topic table can be built. Rebuild the corpus with \`npm run ingest:wwdc\` to populate topic metadata.`, { count: 0, dimension_unpopulated: "topics" });
        }
        return toolSuccess("No session data found. Run `npm run ingest:wwdc` to populate the index.", { count: 0 });
      }
      // Collect all topics across years
      const allTopics = new Set<string>();
      for (const yr of yearKeys) for (const t of years[yr] ?? []) allTopics.add(t.topic);
      // Build cross-year count map
      const topicTotals = new Map<string, number>();
      for (const yr of yearKeys) for (const t of years[yr] ?? []) topicTotals.set(t.topic, (topicTotals.get(t.topic) ?? 0) + t.count);
      const sortedTopics = [...allTopics].sort((a, b) => (topicTotals.get(b) ?? 0) - (topicTotals.get(a) ?? 0)).slice(0, limit);
      const header = `| Topic | ${yearKeys.join(" | ")} |\n|-------|${yearKeys.map(() => "------").join("|")}|`;
      const dataRows = sortedTopics.map((topic) => {
        const cells = yearKeys.map((yr) => {
          const entry = (years[yr] ?? []).find((t) => t.topic === topic);
          return entry ? String(entry.count) : "—";
        });
        return `| ${topic} | ${cells.join(" | ")} |`;
      });
      const md = `# WWDC topics by year (top ${sortedTopics.length})\n\n${header}\n${dataRows.join("\n")}`;
      return toolSuccess(formatResponse(format, md, { years }), { years });
    },
  );

  // ---------- wwdc_sample_code_list ----------
  server.registerTool(
    "wwdc_sample_code_list",
    {
      title: "List WWDC sample code projects",
      description: "Browse all indexed sample code projects with optional year and topic filters. Returns title, URL, kind (zip/github/snippet), and the linked session. Grouped by year.",
      inputSchema: {
        year: z.number().int().optional().describe("Filter to a specific WWDC year."),
        topic: z.string().optional().describe("Session topic substring filter, e.g. 'SwiftUI', 'Swift', 'visionOS'."),
        tag: z.string().optional().describe("Sample code kind filter, e.g. 'zip', 'github'."),
        limit: limitArg,
        offset: offsetArg,
        format: formatArg,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ year, topic, tag, limit, offset, format }) => {
      const { rows, total } = listSampleCode(db, { year, topic, tag, limit, offset });
      if (rows.length === 0) {
        return toolSuccess(`No sample code found${year ? ` for WWDC ${year}` : ""}. Run \`npm run ingest:wwdc\` to populate the index.`, { count: 0 });
      }
      // Group by year
      const grouped = new Map<string, typeof rows>();
      for (const r of rows) {
        const key = r.year !== null ? String(r.year) : "Unknown year";
        if (!grouped.has(key)) grouped.set(key, []);
        grouped.get(key)!.push(r);
      }
      const mdLines: string[] = [`# Sample code projects (${total} total, showing ${rows.length})\n`];
      for (const [yr, entries] of [...grouped.entries()].sort((a, b) => Number(b[0]) - Number(a[0]))) {
        mdLines.push(`## WWDC ${yr}`);
        for (const e of entries) {
          const sessionLink = e.session_id ? ` ([${e.session_title ?? e.session_id}](https://developer.apple.com/wwdc${e.year}/${e.session_number}))` : "";
          mdLines.push(`- [${e.title}](${e.url}) \`${e.kind}\`${sessionLink}`);
        }
      }
      const md = mdLines.join("\n");
      return toolSuccess(formatResponse(format, md, { total, count: rows.length, rows }), { total, count: rows.length, rows });
    },
  );

  // ---------- wwdc_list_sessions ----------
  server.registerTool(
    "wwdc_list_sessions",
    {
      title: "List WWDC sessions for a year",
      description: "Browse all sessions for a given WWDC year with optional topic, transcript, and sample-code filters. Returns session number, title, duration, and flags for transcript/sample-code availability. Use to browse one year. For a cross-year topic or keyword question skip this and use wwdc_search.",
      inputSchema: {
        year: z.number().int().describe("WWDC year, e.g. 2024."),
        sort_by: z.enum(["session_number", "duration", "title"]).default("session_number").describe("Sort column."),
        sort_dir: z.enum(["asc", "desc"]).default("asc").describe("Sort direction."),
        topic: z.string().max(MAX_QUERY_CHARS).optional().describe("Topic substring filter, e.g. 'SwiftUI', 'Swift Concurrency'."),
        has_transcript: z.boolean().optional().describe("Only return sessions with an indexed transcript."),
        has_sample_code: z.boolean().optional().describe("Only return sessions with sample code URLs."),
        limit: z.number().int().min(1).max(100).default(20),
        offset: offsetArg,
        format: formatArg,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ year, sort_by, sort_dir, topic, has_transcript, has_sample_code, limit, offset, format }) => {
      const { rows, total } = listSessionsByYearFull(db, year, {
        sortBy: sort_by,
        sortDir: sort_dir,
        topic,
        hasTranscript: has_transcript,
        hasSampleCode: has_sample_code,
        limit,
        offset,
      });
      if (rows.length === 0) {
        return toolSuccess(`No sessions found for WWDC ${year}${topic ? ` with topic '${sanitizeEcho(topic)}'` : ""}. Run \`npm run ingest:wwdc\` to populate the index.`, { count: 0 });
      }
      const lines = rows.map((r) => {
        const flags = [r.has_transcript ? "📝" : "", r.has_sample_code ? "💻" : ""].filter(Boolean).join(" ");
        return `- [${r.session_number}] [${r.title}](${r.url}) — ${r.duration ?? "?"}min${flags ? " " + flags : ""}`;
      });
      const md = `## WWDC ${year} Sessions (${total} total)\n\n${lines.join("\n")}\n\n_${rows.length} shown / ${total} matched_`;
      return toolSuccess(formatResponse(format, md, { year, total, count: rows.length, rows }), { year, total, count: rows.length, rows });
    },
  );

  // ---------- wwdc_speaker_search ----------
  server.registerTool(
    "wwdc_speaker_search",
    {
      title: "Search sessions by speaker",
      description: "Find all WWDC sessions featuring a speaker. Case-insensitive substring match against the speakers field.",
      inputSchema: {
        speaker: z.string().min(1).max(MAX_QUERY_CHARS).describe("Speaker name (or partial name), e.g. 'Tim Cook', 'Quinn'."),
        year: z.number().int().optional().describe("Restrict to a specific WWDC year."),
        limit: z.number().int().min(1).max(50).default(20),
        format: formatArg,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ speaker, year, limit, format }) => {
      const hits = findSessionsBySpeaker(db, speaker, year, limit);
      if (hits.length === 0) {
        // TL-202 honesty leg: when the speakers dimension is entirely
        // unpopulated, a zero-hit answer must disclose that — otherwise it
        // reads as "this person never presented" when the corpus simply
        // carries no speaker metadata for anyone.
        const coverage = sessionDimensionCoverage(db);
        if (coverage.total > 0 && coverage.speakers === 0) {
          return toolSuccess(`No sessions found for speaker matching '${sanitizeEcho(speaker)}'${year ? ` in WWDC ${year}` : ""}. Speaker data is not populated in this corpus: no indexed session carries speaker metadata, so speaker search cannot match anyone in this corpus version.`, { count: 0, dimension_unpopulated: "speakers" });
        }
        return toolSuccess(`No sessions found for speaker matching '${sanitizeEcho(speaker)}'${year ? ` in WWDC ${year}` : ""}.`, { count: 0 });
      }
      // Group by year
      const grouped = new Map<number, typeof hits>();
      for (const h of hits) {
        const yr = h.year ?? 0;
        if (!grouped.has(yr)) grouped.set(yr, []);
        grouped.get(yr)!.push(h);
      }
      const mdLines: string[] = [`# Speaker search: "${sanitizeEcho(speaker)}"\n`];
      for (const [yr, sessions] of [...grouped.entries()].sort((a, b) => b[0] - a[0])) {
        mdLines.push(`## WWDC ${yr}`);
        for (const s of sessions) {
          const speakersStr = s.speakers?.join(", ") ?? "";
          mdLines.push(`- [${s.title}](${s.url})${speakersStr ? ` — ${speakersStr}` : ""}`);
        }
      }
      return toolSuccess(formatResponse(format, mdLines.join("\n"), { speaker, year, count: hits.length, hits }), { speaker, year, count: hits.length, hits });
    },
  );

  // ---------- wwdc_transcript_search ----------
  server.registerTool(
    "wwdc_transcript_search",
    {
      title: "Full-text search inside WWDC transcripts",
      description: "Search the full text of indexed WWDC transcripts using FTS5. Returns matching sessions with a snippet showing the matched text in context. Use only when the exact words spoken in a talk matter. For a topic or API question skip this and use wwdc_search; for one known API symbol use wwdc_sessions_for_api.",
      inputSchema: {
        query: z.string().min(1).max(MAX_QUERY_CHARS).describe("Search phrase, e.g. 'Swift concurrency structured' or 'observable macro'."),
        year: z.number().int().optional().describe("Restrict to a specific WWDC year."),
        year_min: z.number().int().optional().describe("Minimum WWDC year (inclusive), e.g. 2022."),
        year_max: z.number().int().optional().describe("Maximum WWDC year (inclusive), e.g. 2024."),
        limit: z.number().int().min(1).max(30).default(10),
        offset: offsetArg,
        format: formatArg,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ query, year, year_min, year_max, limit, offset, format }) => {
      const { hits, total } = searchTranscripts(db, ftsQuote(query), { year, yearMin: year_min, yearMax: year_max, limit, offset });
      const safeQuery = sanitizeEcho(query); // TL-035: no raw caller input in rendered markdown
      if (hits.length === 0) {
        return toolSuccess(`No transcript matches for **${safeQuery}**. Try broader terms or check \`wwdc_ingest_status\` to confirm transcripts are indexed.`, { count: 0 });
      }
      const lines = hits.map((h) => {
        const snippet = h.snippet ? `\n  _${h.snippet}_` : "";
        return `- **${h.title}**${h.year ? ` — WWDC ${h.year}` : ""}\n  ${h.url}${snippet}`;
      });
      const md = `# Transcript search: "${safeQuery}"\n\n${lines.join("\n")}\n\n_${hits.length} shown / ${total} matched_`;
      return toolSuccess(formatResponse(format, md, { query, total, count: hits.length, hits }), { query, total, count: hits.length, hits });
    },
  );

  // ---------- apple_doc_list_framework ----------
  server.registerTool(
    "apple_doc_list_framework",
    {
      title: "List Apple docs by framework",
      description: "Browse all indexed Apple documentation symbols and articles for a framework or module. Matches against the modules JSON array and the doc path prefix.",
      inputSchema: {
        framework: z.string().describe("Framework or module name, e.g. 'SwiftUI', 'StoreKit', 'AVFoundation'."),
        type: z.string().optional().describe("Filter by symbol kind or role, e.g. 'protocol', 'struct', 'article'."),
        limit: z.number().int().min(1).max(200).default(50),
        offset: offsetArg,
        format: formatArg,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ framework, type, limit, offset, format }) => {
      const { rows, total } = listDocsByFramework(db, framework, { type, limit, offset });
      if (rows.length === 0) {
        return toolSuccess(`No docs indexed for framework '${sanitizeEcho(framework)}'${type ? ` with type '${sanitizeEcho(type)}'` : ""}. Run \`npm run ingest:appledocs\` to populate the index.`, { count: 0 });
      }
      // Group by role
      const grouped = new Map<string, typeof rows>();
      for (const r of rows) {
        const key = r.type ?? r.role ?? "other";
        if (!grouped.has(key)) grouped.set(key, []);
        grouped.get(key)!.push(r);
      }
      const mdLines: string[] = [`## ${sanitizeEcho(framework)} — ${total} symbols indexed\n`];
      for (const [role, entries] of [...grouped.entries()].sort()) {
        mdLines.push(`### ${role}`);
        for (const e of entries) {
          mdLines.push(`- [${e.title}](${e.url})`);
        }
      }
      mdLines.push(`\n_${rows.length} shown / ${total} total_`);
      return toolSuccess(formatResponse(format, mdLines.join("\n"), { framework, total, count: rows.length, rows }), { framework, total, count: rows.length, rows });
    },
  );

  // ---------- appstore_guideline_get ----------
  server.registerTool(
    "appstore_guideline_get",
    {
      title: "Get App Store guideline by ID or section number",
      description: "Retrieve an indexed App Store Review Guidelines section by slug or section number, including its text and source reference.",
      inputSchema: {
        id: z.string().describe("Guideline anchor slug (e.g. 'safety-1-1') or section number (e.g. '1.1', '3.1.1')."),
        format: formatArg,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ id, format }) => {
      const { exact, partialMatches } = getAppStoreGuidelineById(db, id);
      if (exact) {
        const md = `## App Store Guideline ${exact.sectionNumber || exact.id}: ${exact.title}\n\n${exact.body}\n\n[View on developer.apple.com](${exact.url})`;
        return toolSuccess(formatResponse(format, md, exact), exact);
      }
      if (partialMatches.length > 0) {
        const md = `No exact match for '${sanitizeEcho(id)}'. Closest matches:\n\n${partialMatches.map((g) => `- **${g.sectionNumber || g.id}** — [${g.title}](${g.url})`).join("\n")}`;
        return toolSuccess(formatResponse(format, md, { query: id, partialMatches }), { query: id, partialMatches });
      }
      return toolSuccess(`No guideline found for '${sanitizeEcho(id)}'. Use \`appstore_guidelines_search\` to browse by keyword.`, { count: 0 });
    },
  );

  // ---------- wwdc_ingest_status ----------
  server.registerTool(
    "wwdc_ingest_status",
    {
      title: "Ingest status + what's new",
      description: "Shows the corpus version stamp (ingest date, per-source status, session count), per-source last-run metadata, and the most recent sessions added. Use to confirm which corpus this is and that the index is fresh before querying.",
      inputSchema: {
        since: z.string().optional().describe("ISO timestamp; defaults to 7 days before the latest activity recorded in the index (state-derived, so repeated calls with unchanged state return identical output)."),
        limit: limitArg,
        format: formatArg,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ since, limit, format }) => {
      // Default window is anchored to the newest timestamp in index state
      // (latest ingest run / session update), never to wall-clock call
      // time: this output used to embed `Date.now() - 7d` with millisecond
      // precision, so two calls with unchanged state never matched
      // byte-for-byte and replay/drift checks false-flagged it (TL-006).
      // State is empty -> fixed epoch, so the output is still stable.
      const anchor = latestStateTimestamp(db);
      const sinceIso = since ?? (anchor
        ? new Date(Date.parse(anchor) - 7 * 24 * 3600_000).toISOString()
        : "1970-01-01T00:00:00.000Z");
      const status = listIngestStatus(db);
      const recent = listSessionsAddedSince(db, sinceIso, limit);
      // TL-020: name the corpus state explicitly. Before this, a
      // missing/fresh DB (server creates the volume silently on open)
      // produced a near-blank report ("# Ingest status" + "## Added
      // since 1970-01-01...") that was indistinguishable from a healthy
      // empty index. Corpus state is a pure function of index state, so
      // TL-006 determinism is preserved: the disclosure is stable within
      // a process, and dbFreshlyCreated can only flip across process
      // restarts when the DB file itself was created/deleted between
      // runs (a genuine state change).
      const counts = corpusCounts(db);
      const versionStamp = getLatestCorpusVersion(db);
      // An absent DB file is silently auto-created empty by openDb, so "no
      // stamp + zero sessions" can mean a missing/misconfigured corpus volume
      // rather than a fresh install. Name that state explicitly instead of
      // presenting a healthy-looking empty status.
      const sessionsIndexed = listYears(db).reduce((n, y) => n + y.count, 0);
      const corpusState = versionStamp ? "stamped" : sessionsIndexed > 0 ? "unstamped" : "empty";
      const freshNote = opts.dbFreshlyCreated
        ? ` The database file was created by the server on this launch — expected on a fresh install, but if you already have an index elsewhere, \`WWDC_MCP_DB\` may be pointing at the wrong path.`
        : ``;
      const corpusMd = versionStamp
        ? `\n\n## Corpus version\n- version: ${versionStamp.version}\n- ingested: ${versionStamp.ingestedAt} (via \`--source ${versionStamp.ingestSource}\`)\n- sessions: ${versionStamp.sessionCount}${versionStamp.wwdcYears ? ` (WWDC ${versionStamp.wwdcYears})` : ""}\n- total indexed items: ${versionStamp.totalItems}\n- server version at ingest: ${versionStamp.serverVersion ?? "unknown"}`
        : corpusState === "empty"
          ? `\n\n## Corpus version\n- **EMPTY CORPUS — 0 sessions indexed** in the database at \`${DB_PATH}\`. If this deployment is supposed to have a corpus, the data volume is missing or the DB path is wrong; an absent DB file is created empty on open, so this is how a missing corpus presents.${freshNote} Only run \`npm run ingest:all\` if this is a genuinely new install.`
          : `\n\n## Corpus version\n- **UNSTAMPED CORPUS — ${sessionsIndexed} session${sessionsIndexed === 1 ? "" : "s"} indexed, but no version stamp recorded.** The last ingest run did not complete cleanly (see the per-source errors above); re-run \`npm run ingest:all\` (or the failed source's own ingest) to complete and stamp the corpus.`;
      const md = `# Ingest status\n\n${status.map((s) => `- **${s.source}** — last run: ${s.lastRunAt}, items: ${s.itemsIngested}, errors: ${s.errors}${s.notes ? ` (${s.notes})` : ""}`).join("\n")}${corpusMd}\n\n## Added since ${sinceIso}\n${recent.map((r) => `- [${r.year}] ${r.title} (${r.id})`).join("\n")}`;
      return toolSuccess(formatResponse(format, md, { status, recent, since: sinceIso, corpus: versionStamp, corpus_state: corpusState, db_path: DB_PATH, sessions_indexed: sessionsIndexed, db_freshly_created: opts.dbFreshlyCreated === true, corpus_counts: counts }), { status, recent, since: sinceIso, corpus: versionStamp, corpus_state: corpusState, db_path: DB_PATH, sessions_indexed: sessionsIndexed, db_freshly_created: opts.dbFreshlyCreated === true, corpus_counts: counts });
    },
  );

  // ---------- apple_api_deprecation ----------
  server.registerTool(
    "apple_api_deprecation",
    {
      title: "Apple API deprecation status",
      description: "Check whether an Apple API symbol is deprecated, when it was deprecated, and what replaced it. Looks up by symbol name (e.g. UIWebView, UIAlertView).",
      inputSchema: {
        api_name: z.string().min(1).describe("Symbol name to look up, e.g. \"UIWebView\", \"UIAlertView\""),
        format: formatArg,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ api_name, format }) => {
      const { rows, fallback, state } = getApiDeprecation(db, api_name);
      // TL-035: caller input reflected in rendered markdown must stay a
      // single inert line — strip newlines / bound length so a crafted
      // api_name can't forge headings or echo unboundedly.
      const safeApi = sanitizeEcho(api_name);
      let md: string;
      if (fallback) {
        if (rows.length === 0) {
          md = `# ${safeApi} — deprecation unknown\n\nDeprecation metadata not yet populated (schema migration may not have run). Re-run ingest to populate.\n\nNo matching API found in index.`;
        } else {
          const found = rows.map((r: any) => `- **${r.title}** — ${r.url}`).join("\n");
          md = `# ${safeApi} — deprecation metadata not yet populated\n\nSchema migration may not have run. Re-run ingest with \`--source apple-docs\` to populate deprecation columns.\n\n## Matching docs\n${found}`;
        }
      } else if (state === "deprecated") {
        const items = rows.map((r: any) => {
          const dep = r.deprecated_at ? ` (deprecated ${r.deprecated_at})` : "";
          const intro = r.introduced_at ? `\n- **Introduced:** ${r.introduced_at}` : "";
          const msg = r.deprecated_message ? `\n- **Replacement:** ${r.deprecated_message}` : "";
          return `## ${r.title}${dep}\n- **ID:** ${r.id}\n- **URL:** ${r.url}${intro}${msg}`;
        }).join("\n\n");
        md = `# ${safeApi} — deprecated\n\n${items}`;
      } else if (state === "not_deprecated") {
        // The only state allowed to carry this verdict (TL-194, PR #25):
        // the symbol is indexed AND its deprecation metadata was checked.
        const found = rows.map((r: any) => `- **${r.title}** — ${r.url}`).join("\n");
        md = `# ${safeApi} — not deprecated\n\n**${safeApi}** is in the index and its deprecation metadata has been checked: no deprecation is recorded for it.\n\n## Matching docs\n${found}`;
      } else if (state === "unknown_unchecked") {
        md = `# ${safeApi} — deprecation unknown\n\n**${safeApi}** is in the index, but its deprecation metadata has not been checked yet, so no verdict can be given. An unchecked entry is not evidence that an API is current. Run ingest (\`npm run ingest:all\` — deprecation enrichment is part of it) to populate the check.`;
      } else {
        // unknown_not_indexed — includes the TL-034 empty-index case: a
        // symbol absent from the index supports no verdict either way.
        md = `# ${safeApi} — deprecation unknown\n\n**${safeApi}** is not in the API index, so its deprecation status can't be determined. A missing entry is not evidence that an API is current.\n\nTip: try \`apple_doc_lookup\` for live availability info.`;
      }
      return toolSuccess(formatResponse(format, md, { api_name, rows, fallback, state }), { api_name, rows, fallback, state });
    },
  );

  // ---------- apple_api_availability ----------
  server.registerTool(
    "apple_api_availability",
    {
      title: "Apple API availability (min OS version)",
      description: "Look up the minimum OS version an Apple API was introduced in, and whether it has been deprecated. Uses the apple_docs index.",
      inputSchema: {
        api_name: z.string().min(1).describe("Symbol name, e.g. \"SwiftUI.View\", \"UITableView\""),
        format: formatArg,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ api_name, format }) => {
      const rows = getApiAvailability(db, api_name);
      const safeApi = sanitizeEcho(api_name); // TL-035: no raw caller input in markdown headings
      let md: string;
      if (rows.length === 0) {
        md = `# ${safeApi} — not found\n\nNo entries found in the index. The symbol may not be indexed yet. Try \`wwdc_search\` or \`apple_doc_lookup\`.`;
      } else {
        const items = rows.map((r: any) => {
          const intro = r.introduced_at ? `\n- **Introduced:** ${r.introduced_at}` : "\n- **Introduced:** unknown";
          const dep = r.deprecated === 1 ? `\n- **Deprecated:** ${r.deprecated_at ?? "yes (version unknown)"}` : "\n- **Deprecated:** no";
          return `## ${r.title}\n- **ID:** ${r.id}\n- **URL:** ${r.url}${intro}${dep}`;
        }).join("\n\n");
        md = `# ${safeApi} — availability\n\n${items}`;
      }
      return toolSuccess(formatResponse(format, md, { api_name, rows }), { api_name, rows });
    },
  );

  // ---------- apple_release_notes_search ----------
  server.registerTool(
    "apple_release_notes_search",
    {
      title: "Search Apple release notes",
      description: "Full-text search across Apple OS/SDK release notes (iOS, macOS, Xcode, watchOS, tvOS, visionOS). Returns matching entries with snippets. Use only for release-note entries. For deprecation or introduction questions skip this and use apple_api_deprecation / wwdc_find_api_introduction.",
      inputSchema: {
        query: z.string().min(1).max(MAX_QUERY_CHARS).describe("Search query, e.g. \"SwiftUI deprecation\", \"StoreKit 2\""),
        os: z.enum(["iOS", "macOS", "Xcode", "watchOS", "tvOS", "visionOS"]).optional().describe("Filter by OS/platform"),
        limit: z.number().int().min(1).max(30).default(10),
        offset: offsetArg,
        format: formatArg,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ query, os, limit, offset, format }) => {
      const fts = ftsQuote(query);
      const { rows, tableExists } = searchReleaseNotes(db, fts, { os, limit, offset });
      const safeQuery = sanitizeEcho(query); // TL-035
      let md: string;
      if (!tableExists) {
        md = `# Release notes — not yet ingested\n\nThe \`release_notes\` table does not exist. Run ingest with \`--source release-notes\` to populate.`;
      } else if (rows.length === 0) {
        md = `# Release notes search: ${safeQuery}\n\nNo matches found${os ? ` for ${os}` : ""}.`;
      } else {
        const items = rows.map((r: any) =>
          `- **[${r.os} ${r.version}]** ${r.title}\n  ${r.url}${r.snip ? `\n  _${r.snip}_` : ""}`,
        ).join("\n");
        md = `# Release notes: ${safeQuery}${os ? ` (${os})` : ""}\n\n${items}\n\n_${rows.length} results shown_`;
      }
      return toolSuccess(formatResponse(format, md, { query, os, rows, tableExists }), { query, os, rows, tableExists });
    },
  );

  // ---------- apple_what_replaced ----------
  server.registerTool(
    "apple_what_replaced",
    {
      title: "What replaced a deprecated Apple API",
      description: "Given a deprecated Apple API symbol, finds what replaced it (from the deprecated_message field) and lists WWDC sessions introducing the replacement.",
      inputSchema: {
        api_name: z.string().min(1).describe("Deprecated API name, e.g. \"UIWebView\", \"UIAlertView\""),
        format: formatArg,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ api_name, format }) => {
      const { deprecation, sessions } = findApiReplacement(db, api_name);
      const safeApi = sanitizeEcho(api_name); // TL-035: no raw caller input in markdown headings
      let md: string;
      if (deprecation.length === 0) {
        md = `# ${safeApi} — no replacement info found\n\nNo deprecated entry found in the index for **${safeApi}**. The symbol may not be deprecated or not yet indexed.\n\nTry \`apple_api_deprecation\` to check deprecation status.`;
      } else {
        const depMd = deprecation.map((r: any) => {
          const at = r.deprecated_at ? ` (deprecated ${r.deprecated_at})` : "";
          const msg = r.deprecated_message ? `\n\n**Replacement:** ${r.deprecated_message}` : "\n\n**Replacement:** not specified in metadata.";
          return `## ${r.title}${at}\n${r.url}${msg}`;
        }).join("\n\n");
        const sessMd = sessions.length > 0
          ? `\n\n## WWDC sessions for replacement\n${sessions.map((s: any) => `- **WWDC ${s.year}** — ${s.title}\n  ${s.url}`).join("\n")}`
          : "\n\n## WWDC sessions\nNo sessions matched the replacement symbol.";
        md = `# What replaced ${safeApi}?\n\n${depMd}${sessMd}`;
      }
      return toolSuccess(formatResponse(format, md, { api_name, deprecation, sessions }), { api_name, deprecation, sessions });
    },
  );

  // ---------- apple_search_all ----------
  server.registerTool(
    "apple_search_all",
    {
      title: "Federated search across all Apple content",
      description: "Search all indexed Apple content at once: WWDC sessions, Apple docs, HIG, and Swift Evolution. Results are merged and ranked by relevance. Use only for a quick merged sweep with no filters or judgment. For most questions skip this and use wwdc_search, which covers the same sources plus tutorials with filters and hybrid ranking; do not run both for one query.",
      inputSchema: {
        query: z.string().min(1).max(MAX_QUERY_CHARS).describe("Search query"),
        types: z.array(z.enum(["session", "doc", "hig", "evolution"])).default(["session", "doc", "hig", "evolution"]).describe("Content types to include"),
        limit: z.number().int().min(1).max(40).default(15),
        format: formatArg,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ query, types, limit, format }) => {
      const fts = ftsQuote(query);
      const rows = searchAll(db, fts, { types, limit });
      const safeQuery = sanitizeEcho(query); // TL-035: query reflected in the # heading
      let md: string;
      if (rows.length === 0) {
        md = `# Search all: ${safeQuery}\n\nNo matches found across ${types.join(", ")}.`;
      } else {
        // Group by type
        const grouped: Record<string, any[]> = {};
        for (const r of rows) {
          if (!grouped[r.type]) grouped[r.type] = [];
          grouped[r.type].push(r);
        }
        const sections = Object.entries(grouped).map(([type, hits]) => {
          const label = { session: "WWDC Sessions", doc: "Apple Docs", hig: "Human Interface Guidelines", evolution: "Swift Evolution" }[type] ?? type;
          const items = hits.map((h: any) =>
            `- **${h.title}**${h.year ? ` — WWDC ${h.year}` : ""}\n  ${h.url}${h.snip ? `\n  _${h.snip}_` : ""}`,
          ).join("\n");
          return `## ${label}\n${items}`;
        }).join("\n\n");
        md = `# Search all: ${safeQuery}\n\n_${rows.length} results across ${types.join(", ")}_\n\n${sections}`;
      }
      return toolSuccess(formatResponse(format, md, { query, types, rows }), { query, types, rows });
    },
  );

  // ---------- wwdc_sessions_for_api ----------
  server.registerTool(
    "wwdc_sessions_for_api",
    {
      title: "WWDC sessions mentioning an API symbol",
      description: "Find all WWDC sessions that mention a specific API symbol in title, description, or transcript. Ranked by relevance. Shows year prominently. Use only for one known API symbol. For a general topic skip this and use wwdc_search; to check deprecation or availability use apple_api_deprecation / apple_api_availability instead.",
      inputSchema: {
        symbol: z.string().min(1).describe("API symbol to search for, e.g. \"SwiftData\", \"Observable\", \"SwiftUI.View\""),
        year: z.number().int().optional().describe("Restrict to a specific WWDC year"),
        include_transcript: z.boolean().default(false).describe("If true, include transcript snippet in results"),
        format: formatArg,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ symbol, year, include_transcript, format }) => {
      const fts = ftsQuote(symbol);
      const rows = findSessionsForApi(db, fts, year);
      const safeSymbol = sanitizeEcho(symbol); // TL-035: no raw caller input in markdown headings
      let md: string;
      if (rows.length === 0) {
        md = `# Sessions for: ${safeSymbol}\n\nNo sessions found${year ? ` in WWDC ${year}` : ""}. The symbol may not appear in indexed transcripts or session metadata.`;
      } else {
        const items = rows.map((r: any) => {
          const snip = include_transcript && r.transcript_snip ? `\n  _${r.transcript_snip}_` : "";
          return `- **WWDC ${r.year}** — ${r.title}\n  ${r.url}${snip}`;
        }).join("\n");
        md = `# Sessions mentioning: ${safeSymbol}${year ? ` (WWDC ${year})` : ""}\n\n${items}\n\n_${rows.length} sessions found_`;
      }
      return toolSuccess(formatResponse(format, md, { symbol, year, rows }), { symbol, year, rows });
    },
  );

  // ---------- swift_forum_search ----------
  server.registerTool(
    "swift_forum_search",
    {
      title: "Search Swift Forums",
      description:
        "Full-text search across forums.swift.org discussions, including Swift Evolution proposals discussion, using-swift questions, and development topics. Returns ranked forum posts with title, category, URL, and a content snippet. Useful for finding community discussion around Swift proposals, language behavior, compiler questions, and API usage.",
      inputSchema: {
        query: z.string().min(1).max(MAX_QUERY_CHARS).describe("Search query, e.g. 'sendable', 'actor isolation', 'async sequence', 'SE-0400'."),
        category: z
          .enum(["swift-evolution", "using-swift", "development"])
          .optional()
          .describe("Filter to a specific category. Omit to search all categories."),
        limit: limitArg,
        offset: offsetArg,
        format: formatArg,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ query, category, limit, offset, format }) => {
      const safeFts = ftsQuote(query);
      const rows = searchSwiftForums(db, safeFts, { category, limit, offset });
      const safeQuery = sanitizeEcho(query); // TL-035: no raw caller input in rendered markdown
      if (rows.length === 0) {
        const catNote = category ? ` in category '${category}'` : "";
        const md = `No Swift Forum posts matched '${safeQuery}'${catNote}. Run \`npm run ingest -- --source swift-forums\` to populate the index.`;
        return toolSuccess(formatResponse(format, md, { query, rows: [] }), { query, rows: [] });
      }
      const items = rows.map((r: any) =>
        `- **${r.title}** [${r.category ?? ""}]\n  ${r.url}${r.snip ? `\n  _${r.snip}_` : ""}`,
      ).join("\n");
      const md = `# Swift Forums: ${safeQuery}\n\n${items}\n\n_${rows.length} posts shown_`;
      return toolSuccess(formatResponse(format, md, { query, category, rows }), { query, category, rows });
    },
  );

  // ---------- apple_forum_search ----------
  server.registerTool(
    "apple_forum_search",
    {
      title: "Search Apple Developer Forums",
      description:
        "Full-text search across Apple Developer Forums posts ingested from RSS feeds. Covers SwiftUI, Swift, Combine, and other recent developer discussions. Returns ranked posts with title, URL, and content snippet. Covers Apple Developer Forums only; for official documentation or WWDC sessions skip forum search and use wwdc_search.",
      inputSchema: {
        query: z.string().min(1).max(MAX_QUERY_CHARS).describe("Search query, e.g. 'SwiftUI list performance', 'NavigationStack', 'Combine publisher'."),
        limit: limitArg,
        offset: offsetArg,
        format: formatArg,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ query, limit, offset, format }) => {
      const safeFts = ftsQuote(query);
      const rows = searchAppleDevForums(db, safeFts, { limit, offset });
      const safeQuery = sanitizeEcho(query); // TL-035: no raw caller input in rendered markdown
      if (rows.length === 0) {
        const md = `No Apple Developer Forum posts matched '${safeQuery}'. Run \`npm run ingest -- --source apple-dev-forums\` to populate the index.`;
        return toolSuccess(formatResponse(format, md, { query, rows: [] }), { query, rows: [] });
      }
      const items = rows.map((r: any) =>
        `- **${r.title}**${r.author ? ` — ${r.author}` : ""}${r.published_at ? ` (${r.published_at})` : ""}\n  ${r.url}${r.snip ? `\n  _${r.snip}_` : ""}`,
      ).join("\n");
      const md = `# Apple Developer Forums: ${safeQuery}\n\n${items}\n\n_${rows.length} posts shown_`;
      return toolSuccess(formatResponse(format, md, { query, rows }), { query, rows });
    },
  );

  // ---------- wwdc_session_summary ----------
  server.registerTool(
    "wwdc_session_summary",
    {
      title: "LLM-generated session summary",
      description:
        "Returns the AI-generated structured summary for a WWDC session: 2-3 sentence overview, key APIs, topics, code patterns, and difficulty level. Falls back to the session description if no summary has been generated yet. Run `npm run ingest -- --source session-summaries` to populate.",
      inputSchema: {
        session_id: z.string().min(1).describe("Session ID, e.g. 'wwdc2024-10016'. Use wwdc_search or wwdc_get_session to find IDs."),
        format: formatArg,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ session_id, format }) => {
      const summary = getSessionSummary(db, session_id);
      if (!summary) {
        // Fallback: return session description if exists
        const session = db.prepare(
          `SELECT id, title, year, url, description, topics FROM sessions WHERE id = ?`,
        ).get(session_id) as any;
        if (!session) {
          // TL-083: not-found must travel through the TL-009 error envelope
          // like every sibling get-tool (session_not_found), not as bare text.
          return toolError({ tool: "wwdc_session_summary", error: "session_not_found", status: "not_found", message: `session not found: ${sanitizeEcho(session_id)}`, hint: "Use wwdc_search or wwdc_list_years to find valid session IDs.", fields: { session_id: sanitizeEcho(session_id) } });
        }
        let topics: string[] = [];
        try { topics = JSON.parse(session.topics ?? "[]") as string[]; } catch { /* ignore */ }
        const md = `# ${session.title} — WWDC ${session.year}\n\n${session.url}\n\n## Description (no LLM summary yet)\n${session.description ?? "No description available."}\n\n**Topics:** ${topics.join(", ") || "None"}\n\n_Run \`npm run ingest -- --source session-summaries\` to generate structured summaries._`;
        return toolSuccess(formatResponse(format, md, { session_id, summary: null, session }), { session_id, summary: null, session });
      }
      const md = [
        `# ${summary.title} — WWDC ${summary.year}`,
        `${summary.url}`,
        ``,
        `## Summary`,
        summary.summary,
        ``,
        summary.key_apis.length ? `**Key APIs:** ${summary.key_apis.join(", ")}` : "",
        summary.key_topics.length ? `**Key Topics:** ${summary.key_topics.join(", ")}` : "",
        summary.difficulty ? `**Difficulty:** ${summary.difficulty}` : "",
        summary.code_patterns.length ? `\n## Code Patterns\n${summary.code_patterns.map((p) => `- ${p}`).join("\n")}` : "",
        ``,
        `_Generated by ${summary.model_used ?? "unknown"} at ${summary.generated_at ?? "unknown"}_`,
      ].filter((l) => l !== "").join("\n");
      return toolSuccess(formatResponse(format, md, summary), summary);
    },
  );

  // ---------- apple_cross_references ----------
  server.registerTool(
    "apple_cross_references",
    {
      title: "Apple entity cross-references",
      description:
        "Returns outgoing and/or incoming edges from the cross-reference graph for a given entity. Use to find: which sessions mention an API, which proposals a session implements, which APIs a session covers, related sessions. Build the graph with `npm run ingest -- --source cross-reference`.",
      inputSchema: {
        entity_type: z.enum(["session", "doc", "hig", "evolution", "sample_code"]).describe("Type of the entity."),
        entity_id: z.string().min(1).describe("Entity ID, e.g. 'wwdc2024-10016' for a session, 'swiftui/view' for a doc, 'SE-0428' for a proposal."),
        direction: z.enum(["out", "in", "both"]).default("both").describe("'out' = edges FROM this entity, 'in' = edges TO this entity, 'both' = all."),
        format: formatArg,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ entity_type, entity_id, direction, format }) => {
      const { outgoing, incoming } = getCrossReferences(db, entity_type, entity_id, direction);
      if (outgoing.length === 0 && incoming.length === 0) {
        return toolSuccess(`No cross-references found for ${sanitizeEcho(entity_type)}:${sanitizeEcho(entity_id)} (direction=${direction}). The graph may not be built yet — run \`npm run ingest -- --source cross-reference\`.`, { count: 0 });
      }
      const lines: string[] = [`# Cross-references: ${sanitizeEcho(entity_type)}:${sanitizeEcho(entity_id)}\n`];
      if (outgoing.length > 0) {
        lines.push(`## Outgoing (${outgoing.length})`);
        for (const edge of outgoing) {
          lines.push(`- **${edge.relationship}** → ${edge.to_type}:${edge.to_id} (weight=${edge.weight})`);
        }
      }
      if (incoming.length > 0) {
        lines.push(`\n## Incoming (${incoming.length})`);
        for (const edge of incoming) {
          lines.push(`- **${edge.relationship}** ← ${edge.from_type}:${edge.from_id} (weight=${edge.weight})`);
        }
      }
      const md = lines.join("\n");
      return toolSuccess(formatResponse(format, md, { entity_type, entity_id, direction, outgoing, incoming }), { entity_type, entity_id, direction, outgoing, incoming });
    },
  );

  // ---------- wwdc_index_counts ----------
  server.registerTool(
    "wwdc_index_counts",
    {
      title: "Get indexed corpus row counts",
      description:
        "Get row counts for indexed developer-research corpus tables. Use this read-only health check to see how many sessions, documents, summaries, and cross-reference records are available. It does not export or transfer data.",
      inputSchema: {
        format: formatArg,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ format }) => {
      const rows = getIndexCounts(db);
      const total = rows.reduce((sum, r) => sum + r.count, 0);
      const md = [
        `# Indexed corpus row counts`,
        ``,
        ...rows.map((r) => `- **${r.table_name}**: ${r.count.toLocaleString("en-US")} rows`),
        ``,
        `_Total: ${total.toLocaleString("en-US")} rows across ${rows.length} tables_`,
      ].join("\n");
      return toolSuccess(formatResponse(format, md, { tables: rows, total }), { tables: rows, total });
    },
  );

  // ---------- wwdc_security_manifest ----------
  server.registerTool(
    "wwdc_security_manifest",
    {
      title: "AppDev Atlas security manifest",
      description:
        "Returns the canonical tool list, manifest hash, read-only posture, prompt-injection handling notes, and threat-model summary. Use this to detect tool-surface drift and to remind agents that retrieved content is untrusted evidence.",
      inputSchema: { format: formatArg },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ format }) => {
      const manifest = getSecurityManifest();
      const md = [
        `# AppDev Atlas security manifest`,
        ``,
        `- tools: ${manifest.tool_count}`,
        `- manifest hash: \`${manifest.tool_manifest_hash}\``,
        `- posture: ${manifest.controls.default_posture}`,
        `- transport: ${manifest.controls.transport}`,
        ``,
        `## Controls`,
        ...Object.entries(manifest.controls).map(([key, value]) => `- **${key}:** ${Array.isArray(value) ? value.join(", ") || "none" : value}`),
        ``,
        `## Threat model`,
        ...manifest.threat_model.map((item) => `- ${item}`),
      ].join("\n");
      return toolSuccess(formatResponse(format, md, manifest), manifest);
    },
  );
}

// ---------- helpers ----------

function renderSearchMd(
  query: string,
  hits: SearchHitWithJudgment[],
  total: number,
  judgment?: ReturnType<typeof judgeSearch>,
  detail: "compact" | "standard" | "detailed" = "standard",
): string {
  // TL-035: query is caller input; keep it an inert single line everywhere
  // it's reflected in rendered markdown.
  const safeQuery = sanitizeEcho(query);
  const judgmentMd = judgment
    ? `\n\n## Search judgment\n- relevance band: ${judgment.relevance_band}\n- answer readiness: ${judgment.answer_readiness}${judgment.caveats.length ? `\n- caveats: ${judgment.caveats.join("; ")}` : ""}${judgment.suggested_next_tools.length ? `\n- next tools: ${judgment.suggested_next_tools.join(", ")}` : ""}`
    : "";
  if (hits.length === 0) return `No matches for **${safeQuery}** (total=${total}).${judgmentMd}`;
  const lines = hits.map((h) => {
    const basics = `- **[${h.kind}]** ${h.title}${h.year ? ` — WWDC ${h.year}` : ""}\n  ${h.url}`;
    if (detail === "compact") return basics;
    const snippet = h.snippet ? `\n  _${h.snippet}_` : "";
    const reasons = detail === "detailed" && h.judgment?.reasons.length
      ? `\n  Judgment: ${h.judgment.relevance_band}; ${h.judgment.reasons.join("; ")}`
      : "";
    return `${basics}${snippet}${reasons}`;
  });
  return `# Search: ${safeQuery}\n\n${lines.join("\n")}\n\n_${hits.length} shown / ${total} matched_${judgmentMd}`;
}

function renderSessionMd(s: {
  id: string; title: string; year: number; url: string; description: string;
  topics: string[]; platforms: string[]; speakers?: string[]; duration?: number;
  transcript?: string; sampleCodeUrls: string[]; relatedDocs: string[];
  deepLinks?: { label: string; seconds: number; url: string }[];
}, judgment?: {
  coverage_band: string;
  coverage: { has_transcript: boolean; chapter_count: number; sample_code_count: number; related_doc_count: number };
  caveats: string[];
  suggested_next_tools: string[];
}): string {
  const dur = s.duration ? ` — ${Math.round(s.duration / 60)} min` : "";
  const topics = s.topics.length ? `**Topics:** ${s.topics.join(", ")}\n` : "";
  const plats = s.platforms.length ? `**Platforms:** ${s.platforms.join(", ")}\n` : "";
  const speakers = s.speakers?.length ? `**Speakers:** ${s.speakers.join(", ")}\n` : "";
  const chaps = s.deepLinks && s.deepLinks.length
    ? `\n## Chapters\n${s.deepLinks.map((c) => `- ${c.label} — ${c.url}`).join("\n")}\n`
    : "";
  const sample = s.sampleCodeUrls.length ? `\n## Sample code\n${s.sampleCodeUrls.map((u) => `- ${u}`).join("\n")}\n` : "";
  const docs = s.relatedDocs.length ? `\n## Related docs\n${s.relatedDocs.slice(0, 15).map((u) => `- ${u}`).join("\n")}\n` : "";
  const transcript = s.transcript ? `\n## Transcript (excerpt)\n${s.transcript}\n` : "";
  const judgmentMd = judgment
    ? `\n## Session judgment\n- coverage band: ${judgment.coverage_band}\n- coverage: transcript=${judgment.coverage.has_transcript}, chapters=${judgment.coverage.chapter_count}, sample_code=${judgment.coverage.sample_code_count}, related_docs=${judgment.coverage.related_doc_count}${judgment.caveats.length ? `\n- caveats: ${judgment.caveats.join("; ")}` : ""}\n- next tools: ${judgment.suggested_next_tools.join(", ")}\n`
    : "";
  return `# ${s.title}\nWWDC ${s.year}${dur}\n${topics}${plats}${speakers}\n${s.description}\n\n${s.url}\n${judgmentMd}${chaps}${sample}${docs}${transcript}`;
}

function renderSwiftAuditMd(args: {
  focus: string;
  platforms: string[];
  frameworks: string[];
  feature?: string;
  symptom?: string;
  sessions: SearchHitWithJudgment[];
  docs: SearchHitWithJudgment[];
  tutorials: SearchHitWithJudgment[];
  hig: SearchHitWithJudgment[];
  evolution: SearchHitWithJudgment[];
  appstoreGuidelines?: SearchHit[];
  swiftBook?: SearchHit[];
  validation: string[];
  docHints: AppleDocHint[];
  pathwayHints: Array<{ id: string; title: string; reason: string }>;
  diagnostics: ReturnType<typeof diagnoseWeakHits>;
  summary: {
    readiness_band: string;
    readiness: string;
    caveats: string[];
    next_tools: string[];
  };
}): string {
  const target = [
    `focus=${args.focus}`,
    args.platforms.length ? `platforms=${args.platforms.join(", ")}` : undefined,
    args.frameworks.length ? `frameworks=${args.frameworks.map((f) => sanitizeEcho(f)).join(", ")}` : undefined,
    args.feature ? `feature=${sanitizeEcho(args.feature)}` : undefined,
    args.symptom ? `symptom=${sanitizeEcho(args.symptom)}` : undefined,
  ].filter(Boolean).join("; ");
  const renderHits = (hits: SearchHitWithJudgment[]) => hits.length
    ? hits.map((hit) => `- **${hit.title}**${hit.year ? ` — WWDC ${hit.year}` : ""}\n  ${hit.url}${hit.snippet ? `\n  _${hit.snippet}_` : ""}`).join("\n")
    : "- No local matches.";
  const docHints = args.docHints.length
    ? args.docHints.map((hint) => `- **${hint.title}** — ${hint.url}`).join("\n")
    : "- No direct doc hints matched.";
  const pathways = args.pathwayHints.length
    ? args.pathwayHints.map((pathway) => `- **${pathway.title}** (${pathway.id}) — ${pathway.reason}`).join("\n")
    : "- No archetype pathway matched.";
  const weakHits = args.diagnostics.weak_hig_hits.length
    ? args.diagnostics.weak_hig_hits.map((hit) => `- **${hit.title}** (${hit.id}) — ${hit.reason}`).join("\n")
    : "- No weak HIG hits detected.";
  const guidelinesSection = args.appstoreGuidelines?.length
    ? `\n\n## App Store Review Guidelines\n${args.appstoreGuidelines.map((h) => `- **${h.title}**\n  ${h.url}${h.snippet ? `\n  _${h.snippet}_` : ""}`).join("\n")}`
    : "";
  const swiftBookSection = args.swiftBook?.length
    ? `\n\n## Swift Language Reference\n${args.swiftBook.map((h) => `- **${h.title}**\n  ${h.url}${h.snippet ? `\n  _${h.snippet}_` : ""}`).join("\n")}`
    : "";
  return `# Swift app audit\n\n${target}\n\n## Judgment\n- readiness band: ${args.summary.readiness_band}\n- readiness: ${args.summary.readiness}${args.summary.caveats.length ? `\n- caveats: ${args.summary.caveats.join("; ")}` : ""}\n- next tools: ${args.summary.next_tools.join(", ")}\n\n## Indexed Apple docs\n${renderHits(args.docs)}\n\n## Suggested Apple doc lookups (not verified source evidence)\nThese are curated links to check, not downloaded or corroborated results.\n${docHints}\n\n## Archetype pathways\n${pathways}\n\n## WWDC sessions\n${renderHits(args.sessions)}\n\n## Apple tutorials\n${renderHits(args.tutorials)}\n\n## Human Interface Guidelines\n${renderHits(args.hig)}\n\n## Weak-hit diagnostics\n${weakHits}\n\n## Swift Evolution\n${renderHits(args.evolution)}${guidelinesSection}${swiftBookSection}\n\n## Validation checklist\n${args.validation.map((step) => `- ${step}`).join("\n")}`;
}
