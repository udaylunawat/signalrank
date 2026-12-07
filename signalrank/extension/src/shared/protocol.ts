import type { ExtensionBundle } from "../engine/types";

export const EXTENSION_VERSION = "0.1.0";
export const BUNDLE_TTL_MS = 5 * 60 * 1000; // 5 minutes SWR cache

export const STORAGE_KEYS = {
  AUTH: "sr_auth",
  BUNDLE: "sr_bundle",
  BUNDLE_FETCHED_AT: "sr_bundle_fetched_at",
  PREFETCHED_PDF: "sr_prefetched_pdf"
} as const;

export interface StoredAuth {
  apiBaseUrl: string;
  appBaseUrl?: string;
  token: string;
  tokenPrefix: string;
  serverMode: string;
}

export interface PrefetchedPdf {
  jobId: string;
  filename: string;
  base64: string;
  fetchedAt: number;
}

export interface ExtensionStateResponse {
  connected: boolean;
  serverMode: string | null;
  tokenPrefix: string | null;
  apiBaseUrl: string | null;
  appBaseUrl: string | null;
  bundle: ExtensionBundle | null;
  pdfReady: boolean;
  pdfFilename: string | null;
}

export type RuntimeRequest =
  | { type: "EXCHANGE_PAIR_CODE"; code: string; apiBaseUrl?: string; appBaseUrl?: string }
  | { type: "REVOKE_LOCAL" }
  | { type: "GET_STATE" }
  | { type: "SYNC_NOW" }
  | { type: "GET_PREFETCHED_PDF"; jobId?: string }
  | { type: "SAVE_QA"; question: string; answer: string; tags?: string[] }
  | {
      type: "MARK_APPLIED";
      job_id?: string;
      job_url: string;
      company?: string;
      title?: string;
    };

export type TabCommand = {
  type: "TRIGGER_AUTOFILL";
};

export interface BasicResponse {
  ok: boolean;
  error?: string;
}

export function parsePairInput(
  rawInput: string,
  fallbackApiUrl: string
): { code: string; apiBaseUrl: string } {
  const trimmed = rawInput.trim();
  if (!trimmed.startsWith("sr-pair:")) {
    return { code: trimmed, apiBaseUrl: fallbackApiUrl };
  }
  const b64url = trimmed.slice("sr-pair:".length).trim();
  let b64 = b64url.replace(/-/g, "+").replace(/_/g, "/");
  while (b64.length % 4 !== 0) {
    b64 += "=";
  }
  try {
    const json = atob(b64);
    const parsed = JSON.parse(json) as { apiBaseUrl?: string; api?: string; code?: string };
    return {
      code: (parsed.code || "").trim(),
      apiBaseUrl: (parsed.apiBaseUrl || parsed.api || fallbackApiUrl).trim()
    };
  } catch {
    return { code: trimmed, apiBaseUrl: fallbackApiUrl };
  }
}
