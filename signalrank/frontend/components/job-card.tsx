"use client";

import {
  ArrowUpRight,
  BookmarkCheck,
  BookmarkPlus,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  CircleAlert,
  Clock3,
  Globe,
  LoaderCircle,
  MapPin,
  RotateCcw,
  Sparkles,
  ThumbsDown,
  ThumbsUp,
} from "lucide-react";
import { memo, useId, useMemo, useState, useSyncExternalStore } from "react";
import type {
  CompanyReputationSource,
  Job,
  JobDetail,
  JobFeedbackReason,
  JobFeedbackValue,
} from "@/types";
import ApplicationKit from "@/components/application-kit";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { ErrorBanner } from "@/components/ui/error-banner";
import {
  HowMatchingWorksPopover,
  ScoreBadge,
} from "@/components/ui/score-badge";
import { useSession } from "next-auth/react";
import { api } from "@/lib/api";
import {
  getEffectiveLowMemoryMode,
  getExternalLinkProps,
  getSafeExternalUrl,
  isDesktopRuntime,
  openExternalUrl,
  subscribeLowMemoryMode,
} from "@/lib/desktop";
import {
  APPLICATION_STATUS_LABELS,
  companyTierLabel,
  formatRelativeTime,
  getScoreBand,
  normalizeCompanyTier,
  SCORE_FACTOR_WEIGHTS,
  type FriendlyErrorResult,
  type ScoreBandTone,
} from "@/lib/ui-constants";
import { cn } from "@/lib/utils";

const FEEDBACK_REASONS: Array<{ value: JobFeedbackReason; label: string }> = [
  { value: "wrong_role", label: "Wrong role" },
  { value: "wrong_seniority", label: "Wrong seniority" },
  { value: "wrong_location", label: "Wrong location" },
  { value: "other", label: "Other" },
];

const MONOGRAM_PALETTES = [
  "bg-indigo-100 text-indigo-800 border-indigo-200 dark:bg-indigo-500/20 dark:text-indigo-200 dark:border-indigo-400/30",
  "bg-emerald-100 text-emerald-800 border-emerald-200 dark:bg-emerald-500/20 dark:text-emerald-200 dark:border-emerald-400/30",
  "bg-amber-100 text-amber-900 border-amber-200 dark:bg-amber-500/20 dark:text-amber-200 dark:border-amber-400/30",
  "bg-sky-100 text-sky-900 border-sky-200 dark:bg-sky-500/20 dark:text-sky-200 dark:border-sky-400/30",
  "bg-rose-100 text-rose-800 border-rose-200 dark:bg-rose-500/20 dark:text-rose-200 dark:border-rose-400/30",
  "bg-violet-100 text-violet-800 border-violet-200 dark:bg-violet-500/20 dark:text-violet-200 dark:border-violet-400/30",
  "bg-teal-100 text-teal-900 border-teal-200 dark:bg-teal-500/20 dark:text-teal-200 dark:border-teal-400/30",
] as const;

const BAR_TONE_CLASSES: Record<ScoreBandTone, string> = {
  success: "bg-success-fg",
  primary: "bg-primary dark:bg-indigo-400",
  warning: "bg-warning-fg",
  muted: "bg-muted-foreground/50",
};

function hashString(input: string): number {
  let hash = 0;
  for (let i = 0; i < input.length; i += 1) {
    hash = (hash * 31 + input.charCodeAt(i)) >>> 0;
  }
  return hash;
}

function companyInitials(company: string): string {
  const cleaned = (company ?? "").trim();
  if (!cleaned) return "?";
  const words = cleaned.split(/[\s&/.-]+/).filter(Boolean);
  if (words.length >= 2) {
    return `${words[0][0]}${words[1][0]}`.toUpperCase();
  }
  return cleaned.slice(0, 2).toUpperCase();
}

export function CompanyMonogram({
  company,
  size = "md",
  className,
}: {
  company: string;
  size?: "sm" | "md";
  className?: string;
}) {
  const palette =
    MONOGRAM_PALETTES[
      hashString((company ?? "").trim().toLowerCase() || "company") %
        MONOGRAM_PALETTES.length
    ];
  return (
    <span
      aria-hidden="true"
      className={cn(
        "grid shrink-0 place-items-center border font-semibold tracking-tight select-none",
        size === "sm"
          ? "size-8 rounded-lg text-xs"
          : "size-10 rounded-xl text-sm",
        palette,
        className,
      )}
    >
      {companyInitials(company)}
    </span>
  );
}

const noopSubscribe = () => () => {};

function useDesktopRuntimeFlag() {
  return useSyncExternalStore(noopSubscribe, isDesktopRuntime, () => false);
}

function postedLabel(value: string | null) {
  if (!value) return null;
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return null;
  const days = Math.floor((Date.now() - parsed) / 86_400_000);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  return `${days}d ago`;
}

function formatRoleTrack(lane: string | null | undefined): string | null {
  if (!lane) return null;
  const cleaned = lane.replace(/[_-]+/g, " ").trim();
  if (!cleaned) return null;
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

const COMPANY_TIER_BADGE_CLASSES = {
  S: "border-amber-300/80 bg-amber-50 text-amber-900 dark:border-amber-400/35 dark:bg-amber-500/15 dark:text-amber-200",
  A: "border-primary/25 bg-primary/10 text-primary dark:border-indigo-400/35 dark:bg-indigo-500/15 dark:text-indigo-200",
  B: "border-border bg-secondary text-secondary-foreground",
  C: "border-border bg-muted/60 text-muted-foreground",
} as const;

function reputationSourceHint(
  source: CompanyReputationSource | null | undefined,
): string | null {
  if (source === "ai_assessed") return "AI assessed";
  if (source === "curated_baseline") return "Curated baseline";
  if (source === "manual_override") return "Manual override";
  return null;
}

function CompanyTierBadge({
  tier,
  source,
  compact = false,
  includeTierC = false,
  className,
}: {
  tier: string | null | undefined;
  source?: CompanyReputationSource | null;
  compact?: boolean;
  includeTierC?: boolean;
  className?: string;
}) {
  const normalized = normalizeCompanyTier(tier);
  if (!normalized) return null;
  if (normalized === "C" && !includeTierC) return null;
  const descriptor = companyTierLabel(normalized);
  const fullLabel = descriptor
    ? `Tier ${normalized} · ${descriptor}`
    : `Tier ${normalized}`;
  const sourceNote = reputationSourceHint(source);
  const title = sourceNote ? `${fullLabel} (${sourceNote})` : fullLabel;

  return (
    <span
      title={title}
      className={cn(
        "inline-flex min-h-5 shrink-0 items-center rounded-full border px-2 py-0.5 text-[11px] font-semibold tracking-[-0.01em] whitespace-nowrap",
        COMPANY_TIER_BADGE_CLASSES[normalized],
        className,
      )}
    >
      {compact ? `Tier ${normalized}` : fullLabel}
    </span>
  );
}

function JobScoreDisplay({
  score,
  compact = false,
  className,
}: {
  score: number | null | undefined;
  compact?: boolean;
  className?: string;
}) {
  if (score == null || Number.isNaN(score)) {
    return (
      <span
        aria-label="Catalog role, not yet scored"
        title="Unscored catalog listing"
        className={cn(
          "inline-flex items-center rounded-full border border-border bg-muted/70 px-2.5 py-0.5 text-xs font-medium text-muted-foreground whitespace-nowrap",
          className,
        )}
      >
        Catalog
      </span>
    );
  }
  return <ScoreBadge score={score} compact={compact} className={className} />;
}

function normalizeFactorScore(
  key: (typeof SCORE_FACTOR_WEIGHTS)[number]["key"],
  raw: number | null | undefined,
): number | null {
  if (raw == null || Number.isNaN(raw)) return null;
  if (key === "semantic_score" && raw <= 1) {
    return Math.min(100, Math.max(0, Math.round(raw * 100)));
  }
  return Math.min(100, Math.max(0, Math.round(raw)));
}

function renderInlineMarkdown(text: string): React.ReactNode[] {
  const tokens = text.split(/(\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`)/g);
  return tokens.map((token, idx) => {
    if (token.startsWith("**") && token.endsWith("**") && token.length > 4) {
      return (
        <strong key={idx} className="font-semibold text-foreground">
          {token.slice(2, -2)}
        </strong>
      );
    }
    if (token.startsWith("*") && token.endsWith("*") && token.length > 2) {
      return <em key={idx}>{token.slice(1, -1)}</em>;
    }
    if (token.startsWith("`") && token.endsWith("`") && token.length > 2) {
      return (
        <code
          key={idx}
          className="rounded bg-muted px-1 py-0.5 font-mono text-xs text-foreground"
        >
          {token.slice(1, -1)}
        </code>
      );
    }
    return token;
  });
}

function MarkdownDescription({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);

  const blocks = useMemo(() => {
    const lines = text.split(/\r?\n/);
    const result: React.ReactNode[] = [];
    let listItems: { ordered: boolean; items: string[] } | null = null;
    let paragraphLines: string[] = [];

    const flushParagraph = () => {
      if (paragraphLines.length > 0) {
        result.push(
          <p key={`p-${result.length}`} className="leading-6">
            {renderInlineMarkdown(paragraphLines.join(" "))}
          </p>,
        );
        paragraphLines = [];
      }
    };

    const flushList = () => {
      if (listItems) {
        const Tag = listItems.ordered ? "ol" : "ul";
        result.push(
          <Tag
            key={`list-${result.length}`}
            className={
              listItems.ordered
                ? "list-decimal space-y-1 pl-5"
                : "list-disc space-y-1 pl-5"
            }
          >
            {listItems.items.map((item, idx) => (
              <li key={idx} className="leading-6">
                {renderInlineMarkdown(item)}
              </li>
            ))}
          </Tag>,
        );
        listItems = null;
      }
    };

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) {
        flushParagraph();
        flushList();
        continue;
      }

      const headingMatch = line.match(/^#{1,4}\s+(.+)$/);
      if (headingMatch) {
        flushParagraph();
        flushList();
        result.push(
          <h5
            key={`h-${result.length}`}
            className="pt-1 text-sm font-semibold text-foreground"
          >
            {renderInlineMarkdown(headingMatch[1])}
          </h5>,
        );
        continue;
      }

      const bulletMatch = line.match(/^(?:[-*•])\s+(.+)$/);
      if (bulletMatch) {
        flushParagraph();
        if (listItems && listItems.ordered) flushList();
        if (!listItems) listItems = { ordered: false, items: [] };
        listItems.items.push(bulletMatch[1]);
        continue;
      }

      const orderedMatch = line.match(/^\d+\.\s+(.+)$/);
      if (orderedMatch) {
        flushParagraph();
        if (listItems && !listItems.ordered) flushList();
        if (!listItems) listItems = { ordered: true, items: [] };
        listItems.items.push(orderedMatch[1]);
        continue;
      }

      flushList();
      paragraphLines.push(line);
    }

    flushParagraph();
    flushList();
    return result;
  }, [text]);

  const isLong = text.length > 650 || blocks.length > 5;
  const visibleBlocks = isLong && !expanded ? blocks.slice(0, 4) : blocks;

  return (
    <div
      role="region"
      aria-label="Job description"
      className="mt-2 space-y-2.5 text-sm text-muted-foreground"
    >
      {visibleBlocks}
      {isLong && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
          className="mt-1 h-8 px-2.5 text-xs font-medium text-link hover:text-foreground"
        >
          {expanded ? (
            <>
              Show less
              <ChevronUp className="size-3.5" aria-hidden="true" />
            </>
          ) : (
            <>
              Show full description
              <ChevronDown className="size-3.5" aria-hidden="true" />
            </>
          )}
        </Button>
      )}
    </div>
  );
}

function formatRoleLabel(title: string, company?: string | null): string {
  const trimmed = company?.trim();
  return trimmed ? `${title} at ${trimmed}` : title;
}

function ViewRoleAction({
  job,
  label = "View role",
  size = "sm",
  variant = "default",
  className,
  onError,
}: {
  job: Job;
  label?: string;
  size?: "sm" | "default";
  variant?: "default" | "outline";
  className?: string;
  onError?: (message: string) => void;
}) {
  const { data: session } = useSession();
  const token = (session as { accessToken?: string } | null)?.accessToken ?? "";
  const desktopRuntime = useDesktopRuntimeFlag();
  const lowMemoryMode = useSyncExternalStore(
    subscribeLowMemoryMode,
    getEffectiveLowMemoryMode,
    () => false,
  );
  const safeJobUrl = getSafeExternalUrl(job.job_url);
  const roleTarget = formatRoleLabel(job.title, job.company);
  const accessibleLabel = `View role: ${roleTarget}`;

  function notifyActiveJob() {
    if (!token || !safeJobUrl) return;
    void api.extension
      .setActiveJob(token, {
        job_id: job.id,
        title: job.title,
        company: job.company,
        job_url: safeJobUrl,
      })
      .catch(() => {});
  }

  if (!safeJobUrl) {
    return (
      <Button
        type="button"
        size={size}
        variant="outline"
        disabled
        aria-label={`Link unavailable for ${roleTarget}`}
        className={cn("min-h-8 rounded-xl", className)}
      >
        Link unavailable
      </Button>
    );
  }

  if (!desktopRuntime) {
    const linkProps = getExternalLinkProps(lowMemoryMode);
    return (
      <a
        href={safeJobUrl}
        {...linkProps}
        aria-label={accessibleLabel}
        title={
          lowMemoryMode
            ? "Opens in single reusable tab (Low Memory Mode)"
            : undefined
        }
        onClick={(event) => {
          event.stopPropagation();
          notifyActiveJob();
          if (lowMemoryMode && !event.metaKey && !event.ctrlKey && !event.shiftKey) {
            event.preventDefault();
            void openExternalUrl(safeJobUrl, { reuseTab: true });
          }
        }}
        className={cn(
          buttonVariants({ size, variant }),
          "min-h-8 rounded-xl",
          className,
        )}
      >
        {label}
        <ArrowUpRight className="size-3.5" aria-hidden="true" />
      </a>
    );
  }

  async function handleDesktopOpen(event: React.MouseEvent<HTMLButtonElement>) {
    event.stopPropagation();
    if (!safeJobUrl) return;
    onError?.("");
    notifyActiveJob();
    try {
      await openExternalUrl(safeJobUrl, { reuseTab: lowMemoryMode });
    } catch (err) {
      onError?.(
        err instanceof Error
          ? err.message
          : "This role does not have a secure link we can open.",
      );
    }
  }

  return (
    <Button
      type="button"
      size={size}
      variant={variant}
      aria-label={accessibleLabel}
      onClick={(event) => void handleDesktopOpen(event)}
      className={cn("min-h-8 rounded-xl", className)}
    >
      {label}
      <ArrowUpRight className="size-3.5" aria-hidden="true" />
    </Button>
  );
}

export interface JobDetailPanelProps {
  job: Job;
  detail?: JobDetail | null;
  detailLoading?: boolean;
  detailError?: FriendlyErrorResult | null;
  onRetryDetail?: () => void;
  tracked?: boolean;
  tracking?: boolean;
  onTrack?: (job: Job) => void;
  token?: string;
  feedback?: JobFeedbackValue | null;
  feedbacking?: boolean;
  onFeedback?: (
    job: Job,
    value: JobFeedbackValue,
    reason?: JobFeedbackReason,
  ) => void;
  inDialog?: boolean;
  className?: string;
}

export function JobDetailPanel({
  job,
  detail,
  detailLoading = false,
  detailError = null,
  onRetryDetail,
  tracked = false,
  tracking = false,
  onTrack,
  token = "",
  feedback,
  feedbacking = false,
  onFeedback,
  inDialog = false,
  className,
}: JobDetailPanelProps) {
  const [showFeedbackReasons, setShowFeedbackReasons] = useState(false);
  const [externalError, setExternalError] = useState("");
  const [prevJobId, setPrevJobId] = useState(job.id);
  if (prevJobId !== job.id) {
    setPrevJobId(job.id);
    setShowFeedbackReasons(false);
    setExternalError("");
  }

  const detailJob = detail ?? job;
  const posted = postedLabel(detailJob.date_posted);
  const freshness = formatRelativeTime(detail?.completed_at);
  const normalizedTier = normalizeCompanyTier(detailJob.company_tier);
  const isUnscoredCatalog =
    detailJob.final_score == null || Number.isNaN(detailJob.final_score);
  const roleTrack = formatRoleTrack(detailJob.explanation?.role_fit?.lane);
  const savedLabel = APPLICATION_STATUS_LABELS.interested;

  const factorRows = useMemo(
    () =>
      SCORE_FACTOR_WEIGHTS.map((factor) => {
        const value = normalizeFactorScore(factor.key, detailJob[factor.key]);
        return { ...factor, value };
      }).filter(
        (row): row is (typeof SCORE_FACTOR_WEIGHTS)[number] & { value: number } =>
          row.value != null,
      ),
    [detailJob],
  );

  function submitNegativeFeedback(reason: JobFeedbackReason) {
    setShowFeedbackReasons(false);
    onFeedback?.(job, "not_relevant", reason);
  }

  return (
    <div className={cn("space-y-5", className)}>
      {!inDialog && (
        <div className="flex items-start gap-3">
          <CompanyMonogram company={detailJob.company} size="md" />
          <div className="min-w-0 flex-1">
            <h3 className="text-base font-semibold leading-snug tracking-[-0.02em] text-foreground">
              {detailJob.title}
            </h3>
            <p className="mt-0.5 text-sm font-medium text-muted-foreground">
              {detailJob.company}
            </p>
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
              {detailJob.location && (
                <span className="inline-flex items-center gap-1">
                  <MapPin className="size-3.5 shrink-0" aria-hidden="true" />
                  {detailJob.location}
                </span>
              )}
              {posted && (
                <span className="inline-flex items-center gap-1">
                  <Clock3 className="size-3.5 shrink-0" aria-hidden="true" />
                  {posted}
                </span>
              )}
              {detailJob.site && (
                <span className="inline-flex items-center gap-1 capitalize">
                  <Globe className="size-3.5 shrink-0" aria-hidden="true" />
                  {detailJob.site}
                </span>
              )}
            </div>
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/80 bg-muted/35 px-3.5 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <JobScoreDisplay score={detailJob.final_score} />
          {isUnscoredCatalog ? (
            <span className="text-xs text-muted-foreground">
              Unscored catalog listing
            </span>
          ) : freshness ? (
            <span className="text-xs text-muted-foreground">
              Ranked{" "}
              <time
                dateTime={detail?.completed_at ?? undefined}
                title={freshness.absolute}
              >
                {freshness.relative}
              </time>
            </span>
          ) : null}
        </div>
        <HowMatchingWorksPopover triggerLabel="How matching works" />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <ViewRoleAction
          job={detailJob}
          size="default"
          onError={setExternalError}
        />
        {onTrack && (
          <Button
            type="button"
            variant={tracked ? "secondary" : "outline"}
            size="default"
            aria-pressed={tracked}
            aria-label={
              tracked
                ? `${savedLabel}: ${formatRoleLabel(detailJob.title, detailJob.company)} (click to remove)`
                : `Track ${formatRoleLabel(detailJob.title, detailJob.company)}`
            }
            disabled={tracking}
            onClick={() => onTrack(job)}
            className="rounded-xl"
          >
            {tracked ? (
              <BookmarkCheck className="size-4" aria-hidden="true" />
            ) : (
              <BookmarkPlus className="size-4" aria-hidden="true" />
            )}
            {tracked ? savedLabel : tracking ? "Saving…" : "Track"}
          </Button>
        )}
        {token && (
          <ApplicationKit
            token={token}
            target={{
              jobId: detailJob.id,
              title: detailJob.title,
              company: detailJob.company,
            }}
            className="h-9"
          />
        )}
        {onFeedback && (
          <div className="ml-auto flex items-center gap-1.5">
            <Button
              type="button"
              variant={feedback === "relevant" ? "default" : "outline"}
              size="icon-sm"
              className="size-9 rounded-xl"
              title="Good match"
              aria-label={`Good match: ${formatRoleLabel(detailJob.title, detailJob.company)}`}
              aria-pressed={feedback === "relevant"}
              disabled={feedbacking}
              onClick={() => {
                setShowFeedbackReasons(false);
                onFeedback(job, "relevant");
              }}
            >
              <ThumbsUp className="size-4" aria-hidden="true" />
            </Button>
            <Button
              type="button"
              variant={feedback === "not_relevant" ? "default" : "outline"}
              size="icon-sm"
              className="size-9 rounded-xl"
              title={feedback === "not_relevant" ? "Restore role" : "Not a fit"}
              aria-label={
                feedback === "not_relevant"
                  ? `Restore ${formatRoleLabel(detailJob.title, detailJob.company)}`
                  : `Not a fit: ${formatRoleLabel(detailJob.title, detailJob.company)}`
              }
              aria-pressed={feedback === "not_relevant"}
              disabled={feedbacking}
              onClick={() => {
                if (feedback === "not_relevant") {
                  setShowFeedbackReasons(false);
                  onFeedback(job, "not_relevant");
                } else {
                  setShowFeedbackReasons((current) => !current);
                }
              }}
            >
              {feedback === "not_relevant" ? (
                <RotateCcw className="size-4" aria-hidden="true" />
              ) : (
                <ThumbsDown className="size-4" aria-hidden="true" />
              )}
            </Button>
          </div>
        )}
      </div>

      {externalError && (
        <p role="alert" className="text-sm text-danger-fg">
          {externalError}
        </p>
      )}

      {showFeedbackReasons && (
        <fieldset className="rounded-xl border border-border bg-muted/40 p-3">
          <legend className="px-1 text-xs font-semibold text-foreground">
            What missed the mark?
          </legend>
          <div className="mt-2 flex flex-wrap gap-2">
            {FEEDBACK_REASONS.map((reason) => (
              <Button
                key={reason.value}
                type="button"
                variant="outline"
                size="sm"
                className="min-h-8 rounded-xl"
                disabled={feedbacking}
                onClick={() => submitNegativeFeedback(reason.value)}
              >
                {reason.label}
              </Button>
            ))}
          </div>
        </fieldset>
      )}

      {(normalizedTier || roleTrack || detailJob.is_contract) && (
        <div className="flex flex-wrap items-center gap-1.5">
          {normalizedTier && (
            <CompanyTierBadge
              tier={detailJob.company_tier}
              source={detailJob.company_reputation_source}
              includeTierC
            />
          )}
          {roleTrack && <Badge variant="secondary">Role track: {roleTrack}</Badge>}
          {detailJob.is_contract && <Badge variant="outline">Contract</Badge>}
        </div>
      )}

      {detailJob.company_reputation_rationale && (
        <p className="rounded-xl border border-border/70 bg-muted/25 px-3 py-2.5 text-xs leading-5 text-muted-foreground">
          {detailJob.company_reputation_rationale}
        </p>
      )}

      <section aria-label="Score breakdown" className="space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <h4 className="text-sm font-semibold text-foreground">
            Why this role fits
          </h4>
          <span className="text-xs text-muted-foreground">Signal &amp; weight</span>
        </div>

        {factorRows.length > 0 ? (
          <div className="space-y-2.5">
            {factorRows.map((factor) => {
              const band = getScoreBand(factor.value);
              return (
                <div key={factor.key} className="space-y-1">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="font-medium text-foreground">
                      {factor.label}{" "}
                      <span className="font-normal text-muted-foreground">
                        ({factor.weightLabel})
                      </span>
                    </span>
                    <span className="font-semibold tabular-nums text-foreground">
                      {factor.value}%
                    </span>
                  </div>
                  <div
                    aria-hidden="true"
                    className="h-2 w-full overflow-hidden rounded-full bg-muted"
                  >
                    <div
                      className={cn(
                        "h-full rounded-full transition-[width] duration-300",
                        BAR_TONE_CLASSES[band.tone],
                      )}
                      style={{ width: `${factor.value}%` }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            {isUnscoredCatalog
              ? "This listing is from the full jobs catalog and has not been scored against your profile yet."
              : "Detailed sub-scores are not available for this role yet."}
          </p>
        )}
      </section>

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-1 xl:grid-cols-2">
        <div>
          <h4 className="text-sm font-semibold text-foreground">
            Matched skills
          </h4>
          {detailJob.explanation?.matched_skills?.length ? (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {detailJob.explanation.matched_skills.map((skill) => (
                <Badge key={skill} variant="outline">
                  {skill}
                </Badge>
              ))}
            </div>
          ) : (
            <p className="mt-1.5 text-xs text-muted-foreground">
              No specific skill matches were listed for this posting.
            </p>
          )}
        </div>

        <div>
          <h4 className="text-sm font-semibold text-foreground">
            Possible gaps
          </h4>
          {detailJob.explanation?.concerns?.length ? (
            <ul className="mt-2 space-y-1.5 text-xs leading-5 text-muted-foreground">
              {detailJob.explanation.concerns.map((concern) => (
                <li key={concern} className="flex gap-2">
                  <CircleAlert
                    className="mt-0.5 size-3.5 shrink-0 text-warning-fg"
                    aria-hidden="true"
                  />
                  <span>{concern}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-1.5 text-xs text-muted-foreground">
              No major gaps flagged.
            </p>
          )}
        </div>
      </div>

      <div className="border-t border-border/70 pt-4">
        <h4 className="text-sm font-semibold text-foreground">Role details</h4>
        {detailLoading && !detail ? (
          <div className="mt-3 flex items-center gap-2 text-sm text-muted-foreground">
            <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
            Loading full job description…
          </div>
        ) : detailError && !detail ? (
          <ErrorBanner
            message={detailError.message}
            detail={detailError.detail}
            onRetry={onRetryDetail}
            className="mt-3"
          />
        ) : (
          <MarkdownDescription
            text={
              detailJob.description ||
              "A full job description was not provided by this source. Open the listing to read more."
            }
          />
        )}
      </div>
    </div>
  );
}

export interface JobCardProps {
  job: Job;
  compact?: boolean;
  dense?: boolean;
  selected?: boolean;
  onSelect?: (job: Job) => void;
  titleButtonRef?: (element: HTMLButtonElement | null) => void;
  tracked?: boolean;
  tracking?: boolean;
  onTrack?: (job: Job) => void;
  token?: string;
  feedback?: JobFeedbackValue | null;
  feedbacking?: boolean;
  onFeedback?: (
    job: Job,
    value: JobFeedbackValue,
    reason?: JobFeedbackReason,
  ) => void;
  /** Legacy inline expansion support (optional when split-view is not used). */
  expanded?: boolean;
  detail?: JobDetail | null;
  detailLoading?: boolean;
  detailError?: string;
  onToggleDetails?: (job: Job) => void;
}

function JobCard({
  job,
  compact = false,
  dense = false,
  selected = false,
  onSelect,
  titleButtonRef,
  tracked = false,
  tracking = false,
  onTrack,
  token = "",
  feedback,
  feedbacking = false,
  onFeedback,
  expanded = false,
  detail,
  detailLoading = false,
  detailError = "",
  onToggleDetails,
}: JobCardProps) {
  const titleId = useId();
  const [showFeedbackReasons, setShowFeedbackReasons] = useState(false);
  const [externalError, setExternalError] = useState("");
  const posted = postedLabel(job.date_posted);
  const normalizedTier = normalizeCompanyTier(job.company_tier);
  const hasDisplayTier =
    normalizedTier === "S" ||
    normalizedTier === "A" ||
    normalizedTier === "B";
  const isUnscoredCatalog =
    job.final_score == null || Number.isNaN(job.final_score);
  const matchedSkills = job.explanation?.matched_skills?.slice(0, 3) ?? [];
  const savedLabel = APPLICATION_STATUS_LABELS.interested;
  const isHiddenByFeedback = feedback === "not_relevant";

  function submitNegativeFeedback(reason: JobFeedbackReason) {
    setShowFeedbackReasons(false);
    onFeedback?.(job, "not_relevant", reason);
  }

  function handleSelect() {
    if (onSelect) {
      onSelect(job);
    } else if (onToggleDetails) {
      onToggleDetails(job);
    }
  }

  const feedbackReasonsBlock = !compact && showFeedbackReasons && (
    <fieldset
      className="mt-3 rounded-xl border border-border bg-muted/40 p-3"
      onClick={(event) => event.stopPropagation()}
    >
      <legend className="px-1 text-xs font-semibold text-foreground">
        What missed the mark?
      </legend>
      <div className="mt-2 flex flex-wrap gap-2">
        {FEEDBACK_REASONS.map((reason) => (
          <Button
            key={reason.value}
            type="button"
            variant="outline"
            size="sm"
            className="min-h-8 rounded-xl"
            disabled={feedbacking}
            onClick={() => submitNegativeFeedback(reason.value)}
          >
            {reason.label}
          </Button>
        ))}
      </div>
    </fieldset>
  );

  const legacyExpandedBlock = !compact && !onSelect && expanded && (
    <section
      className="mt-4 rounded-xl border border-border bg-muted/20 p-4"
      aria-label={`Why ${job.title} fits`}
    >
      <JobDetailPanel
        job={job}
        detail={detail}
        detailLoading={detailLoading}
        detailError={detailError ? { message: detailError } : null}
        tracked={tracked}
        tracking={tracking}
        onTrack={onTrack}
        token={token}
        feedback={feedback}
        feedbacking={feedbacking}
        onFeedback={onFeedback}
        inDialog
      />
    </section>
  );

  if (dense && !compact) {
    return (
      <article
        className={cn(
          "group rounded-xl border bg-card px-3.5 py-2.5 shadow-[0_1px_2px_rgba(20,20,35,0.03)] transition-colors",
          selected
            ? "border-primary/60 bg-primary/[0.04] ring-1 ring-primary/25 dark:border-indigo-400/50 dark:bg-indigo-500/10"
            : "border-border/80 hover:border-primary/30",
          isHiddenByFeedback && "opacity-75",
        )}
      >
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <JobScoreDisplay
              score={job.final_score}
              compact
              className="shrink-0"
            />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <h3
                  id={titleId}
                  className="min-w-0 truncate text-sm font-semibold"
                >
                  {onSelect || onToggleDetails ? (
                    <button
                      ref={titleButtonRef}
                      type="button"
                      aria-current={selected ? "true" : undefined}
                      onClick={handleSelect}
                      className="max-w-full truncate rounded text-left font-semibold tracking-[-0.01em] text-foreground hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
                    >
                      {job.title}
                    </button>
                  ) : (
                    <span className="tracking-[-0.01em] text-foreground">
                      {job.title}
                    </span>
                  )}
                </h3>
                {hasDisplayTier && (
                  <CompanyTierBadge
                    tier={job.company_tier}
                    source={job.company_reputation_source}
                    compact
                  />
                )}
              </div>
              <p className="truncate text-xs text-muted-foreground">
                {job.company}
                {job.location ? ` · ${job.location}` : ""}
                {posted ? ` · ${posted}` : ""}
              </p>
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            <ViewRoleAction
              job={job}
              label="View role"
              size="sm"
              onError={setExternalError}
            />
            {onTrack && (
              <Button
                type="button"
                variant={tracked ? "secondary" : "outline"}
                size="sm"
                aria-pressed={tracked}
                aria-label={
                  tracked
                    ? `${savedLabel}: ${formatRoleLabel(job.title, job.company)}`
                    : `Track ${formatRoleLabel(job.title, job.company)}`
                }
                disabled={tracking}
                onClick={() => onTrack(job)}
                className="min-h-8 rounded-xl px-2.5 text-xs"
              >
                {tracked ? (
                  <BookmarkCheck className="size-3.5" aria-hidden="true" />
                ) : (
                  <BookmarkPlus className="size-3.5" aria-hidden="true" />
                )}
                {tracked ? savedLabel : tracking ? "Saving…" : "Track"}
              </Button>
            )}
            {onFeedback && (
              <>
                <Button
                  type="button"
                  variant={feedback === "relevant" ? "default" : "outline"}
                  size="icon-sm"
                  className="size-8 rounded-xl"
                  title="Good match"
                  aria-label={`Good match: ${formatRoleLabel(job.title, job.company)}`}
                  aria-pressed={feedback === "relevant"}
                  disabled={feedbacking}
                  onClick={() => {
                    setShowFeedbackReasons(false);
                    onFeedback(job, "relevant");
                  }}
                >
                  <ThumbsUp className="size-3.5" aria-hidden="true" />
                </Button>
                <Button
                  type="button"
                  variant={isHiddenByFeedback ? "default" : "outline"}
                  size="icon-sm"
                  className="size-8 rounded-xl"
                  title={isHiddenByFeedback ? "Restore role" : "Not a fit"}
                  aria-label={
                    isHiddenByFeedback
                      ? `Restore ${formatRoleLabel(job.title, job.company)}`
                      : `Not a fit: ${formatRoleLabel(job.title, job.company)}`
                  }
                  aria-pressed={isHiddenByFeedback}
                  disabled={feedbacking}
                  onClick={() => {
                    if (isHiddenByFeedback) {
                      setShowFeedbackReasons(false);
                      onFeedback(job, "not_relevant");
                    } else {
                      setShowFeedbackReasons((current) => !current);
                    }
                  }}
                >
                  {isHiddenByFeedback ? (
                    <RotateCcw className="size-3.5" aria-hidden="true" />
                  ) : (
                    <ThumbsDown className="size-3.5" aria-hidden="true" />
                  )}
                </Button>
              </>
            )}
          </div>
        </div>

        {externalError && (
          <p role="alert" className="mt-2 text-xs text-danger-fg">
            {externalError}
          </p>
        )}
        {feedbackReasonsBlock}
        {legacyExpandedBlock}
      </article>
    );
  }

  return (
    <article
      className={cn(
        "group rounded-2xl border bg-card p-4 shadow-[0_1px_2px_rgba(20,20,35,0.03)] transition-all sm:p-5",
        selected
          ? "border-primary/60 bg-primary/[0.03] ring-1 ring-primary/25 dark:border-indigo-400/50 dark:bg-indigo-500/10"
          : "border-border/80 hover:border-primary/30 hover:shadow-[0_12px_30px_rgba(58,48,120,0.08)] motion-safe:hover:-translate-y-0.5",
        isHiddenByFeedback && "opacity-75",
      )}
    >
      <div className="flex items-start gap-3">
        <CompanyMonogram company={job.company} size="md" />

        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
              <h3
                id={titleId}
                className="text-[15px] font-semibold leading-snug tracking-[-0.02em] sm:text-base"
              >
                {onSelect || onToggleDetails ? (
                  <button
                    ref={titleButtonRef}
                    type="button"
                    aria-current={selected ? "true" : undefined}
                    onClick={handleSelect}
                    className="inline-flex max-w-full items-center gap-1 rounded text-left font-semibold text-foreground hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
                  >
                    <span className="truncate">{job.title}</span>
                  </button>
                ) : (
                  <span className="block truncate text-foreground">
                    {job.title}
                  </span>
                )}
              </h3>
              <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
                <p className="truncate text-sm text-muted-foreground">
                  {job.company}
                </p>
                {compact && hasDisplayTier && (
                  <CompanyTierBadge
                    tier={job.company_tier}
                    source={job.company_reputation_source}
                    compact
                  />
                )}
              </div>
            </div>

            <JobScoreDisplay score={job.final_score} className="shrink-0" />
          </div>

          <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            {job.location && (
              <span className="inline-flex items-center gap-1">
                <MapPin className="size-3.5 shrink-0" aria-hidden="true" />
                {job.location}
              </span>
            )}
            {posted && (
              <span className="inline-flex items-center gap-1">
                <Clock3 className="size-3.5 shrink-0" aria-hidden="true" />
                {posted}
              </span>
            )}
            {job.site && <span className="capitalize">via {job.site}</span>}
          </div>

          {!compact &&
            (hasDisplayTier ||
              job.is_contract ||
              matchedSkills.length > 0 ||
              isHiddenByFeedback) && (
              <div className="mt-3 flex flex-wrap items-center gap-1.5">
                {isHiddenByFeedback && (
                  <Badge variant="warning">Hidden by feedback</Badge>
                )}
                {hasDisplayTier && (
                  <CompanyTierBadge
                    tier={job.company_tier}
                    source={job.company_reputation_source}
                  />
                )}
                {job.is_contract && <Badge variant="outline">Contract</Badge>}
                {matchedSkills.map((skill) => (
                  <Badge key={skill} variant="outline">
                    {skill}
                  </Badge>
                ))}
              </div>
            )}

          <div className="mt-4 flex flex-wrap items-center gap-2">
            <ViewRoleAction job={job} size="sm" onError={setExternalError} />

            {onTrack && (
              <Button
                type="button"
                variant={tracked ? "secondary" : "outline"}
                size="sm"
                aria-pressed={tracked}
                aria-label={
                  tracked
                    ? `${savedLabel}: ${formatRoleLabel(job.title, job.company)}`
                    : `Track ${formatRoleLabel(job.title, job.company)}`
                }
                disabled={tracking}
                onClick={() => onTrack(job)}
                className="min-h-8 rounded-xl"
              >
                {tracked ? (
                  <BookmarkCheck className="size-3.5" aria-hidden="true" />
                ) : (
                  <BookmarkPlus className="size-3.5" aria-hidden="true" />
                )}
                {tracked ? savedLabel : tracking ? "Saving…" : "Track"}
              </Button>
            )}

            {compact && token && (
              <ApplicationKit
                token={token}
                target={{
                  jobId: job.id,
                  title: job.title,
                  company: job.company,
                }}
              />
            )}

            {!compact && onSelect && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label={`Inspect ${isUnscoredCatalog ? "role" : "match"} details for ${formatRoleLabel(job.title, job.company)}`}
                onClick={() => onSelect(job)}
                className="min-h-8 rounded-xl text-xs text-muted-foreground hover:text-foreground"
              >
                <Sparkles className="size-3.5" aria-hidden="true" />
                {isUnscoredCatalog ? "Details" : "Why it fits"}
                <ChevronRight className="size-3.5" aria-hidden="true" />
              </Button>
            )}

            {!compact && !onSelect && onToggleDetails && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-expanded={expanded}
                aria-label={`Why ${formatRoleLabel(job.title, job.company)} fits`}
                onClick={() => onToggleDetails(job)}
                className="min-h-8 rounded-xl"
              >
                Why it fits
                {expanded ? (
                  <ChevronUp className="size-3.5" aria-hidden="true" />
                ) : (
                  <ChevronDown className="size-3.5" aria-hidden="true" />
                )}
              </Button>
            )}

            {!compact && onFeedback && (
              <div className="ml-auto flex items-center gap-1.5">
                <Button
                  type="button"
                  variant={feedback === "relevant" ? "default" : "outline"}
                  size="icon-sm"
                  className="size-8 rounded-xl"
                  title="Good match"
                  aria-label={`Good match: ${formatRoleLabel(job.title, job.company)}`}
                  aria-pressed={feedback === "relevant"}
                  disabled={feedbacking}
                  onClick={() => {
                    setShowFeedbackReasons(false);
                    onFeedback(job, "relevant");
                  }}
                >
                  <ThumbsUp className="size-3.5" aria-hidden="true" />
                </Button>
                <Button
                  type="button"
                  variant={isHiddenByFeedback ? "default" : "outline"}
                  size="icon-sm"
                  className="size-8 rounded-xl"
                  title={isHiddenByFeedback ? "Restore role" : "Not a fit"}
                  aria-label={
                    isHiddenByFeedback
                      ? `Restore ${formatRoleLabel(job.title, job.company)}`
                      : `Not a fit: ${formatRoleLabel(job.title, job.company)}`
                  }
                  aria-pressed={isHiddenByFeedback}
                  disabled={feedbacking}
                  onClick={() => {
                    if (isHiddenByFeedback) {
                      setShowFeedbackReasons(false);
                      onFeedback(job, "not_relevant");
                    } else {
                      setShowFeedbackReasons((current) => !current);
                    }
                  }}
                >
                  {isHiddenByFeedback ? (
                    <RotateCcw className="size-3.5" aria-hidden="true" />
                  ) : (
                    <ThumbsDown className="size-3.5" aria-hidden="true" />
                  )}
                </Button>
              </div>
            )}
          </div>

          {externalError && (
            <p role="alert" className="mt-3 text-sm text-danger-fg">
              {externalError}
            </p>
          )}

          {feedbackReasonsBlock}
          {legacyExpandedBlock}
        </div>
      </div>
    </article>
  );
}

export default memo(JobCard);
