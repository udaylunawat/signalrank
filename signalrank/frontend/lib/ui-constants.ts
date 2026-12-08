import { ApiError } from "@/lib/api";
import { isDesktopMode } from "@/lib/desktop";
import type { ApplicationStatus, CompanyReputationTier } from "@/types";

export const SCORE_BANDS = {
  EXCELLENT_MIN: 80,
  STRONG_MIN: 65,
  POSSIBLE_MIN: 45,
} as const;

export type ScoreBandKey = "excellent" | "strong" | "possible" | "low";
export type ScoreBandTone = "success" | "primary" | "warning" | "muted";

export interface ScoreBand {
  key: ScoreBandKey;
  label: string;
  shortLabel: string;
  tone: ScoreBandTone;
  minScore: number;
}

export function getScoreBand(score: number | null | undefined): ScoreBand {
  if (score == null || Number.isNaN(score)) {
    return {
      key: "low",
      label: "Unscored",
      shortLabel: "N/A",
      tone: "muted",
      minScore: 0,
    };
  }
  const rounded = Math.round(score);
  if (rounded >= SCORE_BANDS.EXCELLENT_MIN) {
    return {
      key: "excellent",
      label: "Excellent",
      shortLabel: "Exc",
      tone: "success",
      minScore: SCORE_BANDS.EXCELLENT_MIN,
    };
  }
  if (rounded >= SCORE_BANDS.STRONG_MIN) {
    return {
      key: "strong",
      label: "Strong",
      shortLabel: "Str",
      tone: "primary",
      minScore: SCORE_BANDS.STRONG_MIN,
    };
  }
  if (rounded >= SCORE_BANDS.POSSIBLE_MIN) {
    return {
      key: "possible",
      label: "Possible",
      shortLabel: "Pos",
      tone: "warning",
      minScore: SCORE_BANDS.POSSIBLE_MIN,
    };
  }
  return {
    key: "low",
    label: "Low fit",
    shortLabel: "Low",
    tone: "muted",
    minScore: 0,
  };
}

export interface ScoreFactorWeight {
  key: "semantic_score" | "skills_score" | "company_score" | "seniority_score" | "location_score" | "recency_score";
  label: string;
  weightLabel: string;
  weightPct: number;
  description: string;
}

export const SCORE_FACTOR_WEIGHTS: readonly ScoreFactorWeight[] = [
  {
    key: "company_score",
    label: "Employer reputation",
    weightLabel: "45%",
    weightPct: 45,
    description: "Signal around company quality, brand standing, and your employer preferences.",
  },
  {
    key: "skills_score",
    label: "Skills match",
    weightLabel: "25%",
    weightPct: 25,
    description: "Semantic relevance and skill overlap between your resume and the posting.",
  },
  {
    key: "location_score",
    label: "Location fit",
    weightLabel: "12%",
    weightPct: 12,
    description: "How well the work location or remote policy matches your preferences.",
  },
  {
    key: "seniority_score",
    label: "Seniority alignment",
    weightLabel: "10%",
    weightPct: 10,
    description: "Match between the role level and your experience.",
  },
  {
    key: "recency_score",
    label: "Freshness",
    weightLabel: "8%",
    weightPct: 8,
    description: "Newer listings score higher so you can apply earlier.",
  },
] as const;

export const COMPANY_TIER_LABELS: Record<CompanyReputationTier, string> = {
  S: "Exceptional",
  A: "Strong",
  B: "Established",
  C: "Standard",
};

export function normalizeCompanyTier(
  tier: string | null | undefined,
): CompanyReputationTier | null {
  if (!tier) return null;
  const cleaned = tier.trim().replace(/^tier_/i, "").toUpperCase();
  if (cleaned === "SS" || cleaned === "S") return "S";
  if (cleaned === "A" || cleaned === "B" || cleaned === "C") return cleaned;
  return null;
}

export function companyTierLabel(tier: string | null | undefined): string | null {
  const normalized = normalizeCompanyTier(tier);
  return normalized ? COMPANY_TIER_LABELS[normalized] : null;
}

export const APPLICATION_STATUSES: readonly ApplicationStatus[] = [
  "interested",
  "applied",
  "phone_screen",
  "interview",
  "offer",
  "rejected",
  "archived",
] as const;

export const ACTIVE_APPLICATION_STATUSES: readonly ApplicationStatus[] = [
  "interested",
  "applied",
  "phone_screen",
  "interview",
  "offer",
] as const;

export const CLOSED_APPLICATION_STATUSES: readonly ApplicationStatus[] = [
  "rejected",
  "archived",
] as const;

export const APPLICATION_STATUS_LABELS: Record<ApplicationStatus, string> = {
  interested: "Saved",
  applied: "Applied",
  phone_screen: "Phone screen",
  interview: "Interview",
  offer: "Offer",
  rejected: "Rejected",
  archived: "Archived",
};

export const RESUME_ACCEPT = ".pdf,.docx,.txt";
export const RESUME_ACCEPT_LABEL = "PDF, DOCX, or TXT";

export type RunPhase =
  | "idle"
  | "queued"
  | "searching"
  | "phase1_ready"
  | "phase2_enriching"
  | "complete"
  | "partial"
  | "failed"
  | "cancelled";

export function stageLabel(
  stage?: string | null,
  phase?: RunPhase | string | null,
  status?: string | null,
): string {
  const normalizedPhase = phase?.toLowerCase().trim();
  if (normalizedPhase === "phase1_ready") {
    return "Preliminary ranking ready · refining matches";
  }
  if (normalizedPhase === "phase2_enriching") {
    return "Refining rankings with deeper analysis";
  }
  if (normalizedPhase === "complete") {
    return "Rankings up to date";
  }

  const normalizedStage = stage?.toLowerCase().trim() ?? "";
  if (normalizedStage) {
    if (normalizedStage.includes("plan") || normalizedStage.includes("query")) {
      return "Planning search queries";
    }
    if (
      normalizedStage.includes("search") ||
      normalizedStage.includes("scrape") ||
      normalizedStage.includes("ingest") ||
      normalizedStage.includes("fetch") ||
      normalizedStage.includes("collect")
    ) {
      return "Searching job sources";
    }
    if (normalizedStage.includes("normaliz") || normalizedStage.includes("clean")) {
      return "Cleaning job listings";
    }
    if (normalizedStage.includes("dedup")) {
      return "Removing duplicate roles";
    }
    if (
      normalizedStage.includes("assess") ||
      normalizedStage.includes("compan") ||
      normalizedStage.includes("reputation")
    ) {
      return "Checking employer reputation";
    }
    if (
      normalizedStage.includes("enrich") ||
      normalizedStage.includes("phase2") ||
      normalizedStage.includes("refin") ||
      normalizedStage.includes("llm")
    ) {
      return "Refining rankings with deeper analysis";
    }
    if (
      normalizedStage.includes("rank") ||
      normalizedStage.includes("score") ||
      normalizedStage.includes("match") ||
      normalizedStage.includes("phase1")
    ) {
      return "Ranking matches for your profile";
    }
    if (
      normalizedStage.includes("persist") ||
      normalizedStage.includes("save") ||
      normalizedStage.includes("final")
    ) {
      return "Saving ranked matches";
    }
  }

  const normalizedStatus = status?.toLowerCase().trim();
  if (normalizedStatus === "pending" || normalizedPhase === "queued") {
    return "Waiting for search to start";
  }
  if (normalizedStatus === "success") {
    return "Search complete";
  }
  if (normalizedStatus === "partial" || normalizedPhase === "partial") {
    return "Finished with partial source coverage";
  }
  if (normalizedStatus === "failed" || normalizedPhase === "failed") {
    return "Search could not finish";
  }
  if (normalizedStatus === "cancelled" || normalizedPhase === "cancelled") {
    return "Search cancelled";
  }
  return "Updating your matches";
}

export interface FriendlyErrorResult {
  message: string;
  detail?: string;
}

function isAbortError(err: unknown): boolean {
  return (
    err instanceof DOMException && err.name === "AbortError"
  ) || (
    err instanceof Error && err.name === "AbortError"
  );
}

export function friendlyError(
  err: unknown,
  context?: string,
): FriendlyErrorResult {
  const desktop = isDesktopMode();

  if (isAbortError(err)) {
    return { message: "Request cancelled." };
  }

  const prefix = context ? `${context}: ` : "";

  if (err instanceof ApiError) {
    const rawDetail = err.message?.trim();
    const isGenericStatus = /^Request failed with status \d+$/i.test(rawDetail);
    const detail = rawDetail && !isGenericStatus ? rawDetail : undefined;

    if (err.status === 401 || err.status === 403) {
      return {
        message: desktop
          ? "Your local session expired. Reload to reconnect."
          : "Your session expired. Sign in again to continue.",
        detail,
      };
    }
    if (err.status === 404) {
      return {
        message: `${prefix}We couldn't find what you requested.`,
        detail,
      };
    }
    if (err.status === 408 || err.status === 504) {
      return {
        message: desktop
          ? "The local service took too long to respond. Try again."
          : "SignalRank is taking too long to respond. Try again in a moment.",
        detail,
      };
    }
    if (err.status === 413) {
      return {
        message: "That file is too large. Upload a smaller resume file.",
        detail,
      };
    }
    if (err.status === 422 || err.status === 400) {
      return {
        message: detail
          ? detail.replace(/^\d{3}:\s*/, "")
          : `${prefix}Please check your entries and try again.`,
        detail: detail && detail.length > 140 ? detail : undefined,
      };
    }
    if (err.status === 429) {
      return {
        message: "Too many requests right now. Wait a moment and try again.",
        detail,
      };
    }
    if (err.status >= 500) {
      return {
        message: desktop
          ? `${prefix}The local service ran into an error. Try again.`
          : `${prefix}SignalRank is temporarily unavailable. Try again in a moment.`,
        detail,
      };
    }
    return {
      message: `${prefix}Something went wrong. Try again.`,
      detail,
    };
  }

  if (err instanceof TypeError && /fetch|network/i.test(err.message)) {
    return {
      message: desktop
        ? "Couldn't connect to the local SignalRank service. Check that it is running and retry."
        : "Couldn't reach SignalRank. Check your internet connection and try again.",
      detail: err.message,
    };
  }

  if (err instanceof Error) {
    const cleaned = err.message.replace(/^\d{3}:\s*/, "").trim();
    if (!cleaned || /^Request failed with status \d+$/i.test(cleaned)) {
      return {
        message: `${prefix}Something went wrong. Please try again.`,
        detail: err.message || undefined,
      };
    }
    if (/traceback|exception|sql|econnrefused|fetch failed|status 5\d\d/i.test(cleaned)) {
      return {
        message: desktop
          ? `${prefix}The local service hit an unexpected error. Try again.`
          : `${prefix}Something went wrong on our side. Try again in a moment.`,
        detail: cleaned,
      };
    }
    return { message: cleaned };
  }

  if (typeof err === "string" && err.trim()) {
    const cleaned = err.replace(/^\d{3}:\s*/, "").trim();
    if (/traceback|exception|econnrefused|status 5\d\d/i.test(cleaned)) {
      return {
        message: `${prefix}Something went wrong. Try again in a moment.`,
        detail: cleaned,
      };
    }
    return { message: cleaned };
  }

  return {
    message: `${prefix}Something went wrong. Please try again.`,
  };
}

export interface RelativeTimeResult {
  relative: string;
  absolute: string;
}

export function formatRelativeTime(
  iso: string | null | undefined,
  nowMs: number = Date.now(),
): RelativeTimeResult | null {
  if (!iso) return null;
  const date = new Date(iso);
  const time = date.getTime();
  if (Number.isNaN(time)) return null;

  const absolute = date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

  const diffSec = Math.round((nowMs - time) / 1000);
  if (diffSec < 45) return { relative: "just now", absolute };
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return { relative: `${diffMin}m ago`, absolute };
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return { relative: `${diffHr}h ago`, absolute };
  const diffDay = Math.round(diffHr / 24);
  if (diffDay < 30) return { relative: `${diffDay}d ago`, absolute };
  const diffMo = Math.round(diffDay / 30);
  if (diffMo < 12) return { relative: `${diffMo}mo ago`, absolute };
  const diffYr = Math.round(diffDay / 365);
  return { relative: `${diffYr}y ago`, absolute };
}

export function formatElapsed(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  if (safe < 60) return `${safe}s`;
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return secs === 0 ? `${mins}m` : `${mins}m ${secs}s`;
}
