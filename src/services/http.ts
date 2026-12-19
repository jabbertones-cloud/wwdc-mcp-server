/**
 * Shared HTTP client — axios with retry, timeout, polite User-Agent.
 */
import axios, { AxiosError, AxiosRequestConfig } from "axios";
import { REQUEST_TIMEOUT_MS, REQUEST_RETRY, USER_AGENT } from "../constants.js";

const client = axios.create({
  timeout: REQUEST_TIMEOUT_MS,
  headers: { "User-Agent": USER_AGENT, Accept: "application/json, text/html;q=0.9,*/*;q=0.5" },
  // Follow redirects automatically (default)
  maxRedirects: 5,
  validateStatus: () => true, // handle ourselves
});

/**
 * TL-211: one record per attempt, delivered to the caller's onAttempt hook.
 * The retry loop previously collapsed every failure mode into one thrown
 * error, so a caller could not tell a no-response timeout from a slow 5xx —
 * the two paths take the same ~30s and landed in the same generic catch.
 */
export interface HttpAttemptInfo {
  /** 1-based attempt number. */
  attempt: number;
  outcome: "success" | "http_status" | "transport_error";
  /** HTTP status, when a response was received. */
  status?: number;
  /** Transport error code (ECONNABORTED, ETIMEDOUT, ECONNREFUSED, ...), when no response arrived. */
  code?: string;
  elapsedMs: number;
}

export interface HttpGetOptions extends AxiosRequestConfig {
  /**
   * Per-call retry override (default REQUEST_RETRY). Interactive callers
   * (TL-157: apple_doc_lookup) bound their total worst case below the MCP
   * client's 60s default request timeout; ingest callers keep the default.
   * A per-call `timeout` (AxiosRequestConfig) likewise overrides the
   * client's REQUEST_TIMEOUT_MS for that call only.
   */
  retries?: number;
  /**
   * TL-211: per-attempt observability hook. Fires once per attempt with the
   * attempt's outcome/class/elapsed. Observability only — the hook's return
   * value is ignored and it never alters retry behaviour.
   */
  onAttempt?: (info: HttpAttemptInfo) => void;
}

export async function httpGet<T = unknown>(
  url: string,
  opts: HttpGetOptions = {},
): Promise<{ data: T; status: number; headers: Record<string, string> }> {
  const maxRetries = opts.retries ?? REQUEST_RETRY;
  const { retries: _retries, onAttempt: _onAttempt, ...axiosOpts } = opts;
  const onAttempt = opts.onAttempt;
  let lastErr: unknown = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const startedAt = Date.now();
    try {
      const resp = await client.get<T>(url, axiosOpts);
      if (resp.status >= 200 && resp.status < 300) {
        onAttempt?.({ attempt: attempt + 1, outcome: "success", status: resp.status, elapsedMs: Date.now() - startedAt });
        return {
          data: resp.data,
          status: resp.status,
          headers: resp.headers as Record<string, string>,
        };
      }
      if (resp.status >= 500 || resp.status === 429) {
        onAttempt?.({ attempt: attempt + 1, outcome: "http_status", status: resp.status, elapsedMs: Date.now() - startedAt });
        lastErr = new HttpError(resp.status, `${url} → HTTP ${resp.status}`);
        await delay(200 * (attempt + 1) ** 2);
        continue;
      }
      onAttempt?.({ attempt: attempt + 1, outcome: "http_status", status: resp.status, elapsedMs: Date.now() - startedAt });
      throw new HttpError(resp.status, `${url} → HTTP ${resp.status}`);
    } catch (e) {
      const isAxios = e instanceof AxiosError;
      // The HttpError thrown above for a non-retriable status is not an
      // AxiosError and was already reported; only transport failures (no
      // usable response) are reported here.
      if (isAxios) {
        onAttempt?.({ attempt: attempt + 1, outcome: "transport_error", code: e.code, elapsedMs: Date.now() - startedAt });
      }
      const retriable = isAxios && (!e.response || e.code === "ECONNABORTED" || e.code === "ETIMEDOUT");
      if (retriable && attempt < maxRetries) {
        await delay(300 * (attempt + 1) ** 2);
        lastErr = e;
        continue;
      }
      throw e;
    }
  }
  throw lastErr ?? new Error("httpGet: unknown error");
}

export class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
