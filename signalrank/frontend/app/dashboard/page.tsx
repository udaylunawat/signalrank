"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useSession } from "next-auth/react";
import {
  AlertTriangle,
  ArrowRight,
  BriefcaseBusiness,
  CheckCircle2,
  Clock3,
  DatabaseZap,
  Globe,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Target,
} from "lucide-react";
import AppShell from "@/components/app-shell";
import JobCard from "@/components/job-card";
import { useRunState } from "@/components/run-state-provider";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { ErrorBanner } from "@/components/ui/error-banner";
import { HowMatchingWorksPopover } from "@/components/ui/score-badge";
import { api } from "@/lib/api";
import {
  SCORE_BANDS,
  formatElapsed,
  formatRelativeTime,
  friendlyError,
  stageLabel,
  type FriendlyErrorResult,
} from "@/lib/ui-constants";
import type {
  Job,
  JobsResponse,
  OnboardingStatus,
  Run,
  SourceRunStat,
} from "@/types";

function runBadgeMeta(
  run: Run | null,
  hasFetchError: boolean,
): { label: string; variant: "default" | "secondary" | "success" | "warning" | "danger" } {
  if (hasFetchError) {
    return { label: "Status unavailable", variant: "danger" };
  }
  if (!run) {
    return { label: "Not started", variant: "secondary" };
  }
  switch (run.status) {
    case "pending":
      return { label: "Queued", variant: "secondary" };
    case "running":
      return { label: "Updating", variant: "secondary" };
    case "success":
      return { label: "Up to date", variant: "success" };
    case "partial":
      return { label: "Partial coverage", variant: "warning" };
    case "failed":
      return { label: "Search failed", variant: "danger" };
    case "cancelled":
      return { label: "Cancelled", variant: "secondary" };
  }
}

function sourceName(stat: SourceRunStat) {
  return stat.provider ?? stat.source ?? "Job source";
}

function humanSourceError(stat: SourceRunStat): string {
  const raw = stat.error || stat.error_summary;
  if (!raw) return "Couldn’t fetch fresh listings from this source";
  return friendlyError(raw).message;
}

export default function DashboardPage() {
  const { data: session } = useSession();
  const router = useRouter();
  const token = (session as { accessToken?: string } | null)?.accessToken ?? "";

  const {
    latestRun,
    activeRun,
    isRunActive,
    isLoadingRun,
    triggering,
    phase,
    elapsedSeconds,
    pendingResultsUpdate,
    pendingResultsCount,
    resultsVersion,
    runFetchError,
    runError,
    triggerRun,
    acknowledgeResultsUpdate,
    refreshRun,
  } = useRunState();

  const [jobs, setJobs] = useState<Job[]>([]);
  const [jobsMeta, setJobsMeta] = useState<JobsResponse | null>(null);
  const [onboarding, setOnboarding] = useState<OnboardingStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshingMatches, setRefreshingMatches] = useState(false);
  const [jobsError, setJobsError] = useState<FriendlyErrorResult | null>(null);

  const jobsCountRef = useRef(0);
  const appliedVersionRef = useRef(0);
  jobsCountRef.current = jobs.length;

  const loadJobs = useCallback(async () => {
    if (!token) return;
    const response = await api.jobs.list(token, { page: 1, limit: 10, sort: "match" });
    setJobs(response.jobs);
    setJobsMeta(response);
    setJobsError(null);
  }, [token]);

  const loadDashboardData = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    setJobsError(null);
    try {
      const [jobsResult, onboardingResult] = await Promise.allSettled([
        api.jobs.list(token, { page: 1, limit: 10, sort: "match" }),
        api.onboarding.status(token),
      ]);
      if (jobsResult.status === "fulfilled") {
        setJobs(jobsResult.value.jobs);
        setJobsMeta(jobsResult.value);
      } else {
        setJobsError(friendlyError(jobsResult.reason, "Couldn’t load your matches"));
      }
      if (onboardingResult.status === "fulfilled") {
        setOnboarding(onboardingResult.value);
      }
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    if (!token) return;
    void loadDashboardData();
  }, [loadDashboardData, token]);

  // If the user has no cards on screen yet (first run), load automatically when new results arrive.
  // If cards are already visible, keep them stable and surface the non-disruptive update pill instead.
  useEffect(() => {
    if (!pendingResultsUpdate || resultsVersion === appliedVersionRef.current) return;
    if (jobsCountRef.current === 0 && !loading) {
      appliedVersionRef.current = resultsVersion;
      void loadJobs().then(() => {
        acknowledgeResultsUpdate();
      });
    }
  }, [acknowledgeResultsUpdate, loadJobs, loading, pendingResultsUpdate, resultsVersion]);

  async function handleShowUpdatedMatches() {
    if (refreshingMatches) return;
    setRefreshingMatches(true);
    try {
      await loadJobs();
      appliedVersionRef.current = resultsVersion;
      acknowledgeResultsUpdate();
    } catch (err) {
      setJobsError(friendlyError(err, "Couldn’t load updated matches"));
    } finally {
      setRefreshingMatches(false);
    }
  }

  function handleTriggerRun() {
    if (needsResume) {
      router.push("/onboarding");
      return;
    }
    void triggerRun();
  }

  const run = activeRun ?? latestRun;
  const needsResume = onboarding?.has_resume === false;

  const strongMatches = useMemo(
    () =>
      jobsMeta?.strong_count ??
      jobs.filter((job) => (job.final_score ?? 0) >= SCORE_BANDS.STRONG_MIN).length,
    [jobs, jobsMeta?.strong_count],
  );

  const totalRanked = jobsMeta?.total ?? run?.job_count ?? jobs.length;
  const catalogTotal = jobsMeta?.catalog_total ?? null;

  const completedAt = jobsMeta?.completed_at ?? run?.finished_at ?? null;
  const freshness = useMemo(() => formatRelativeTime(completedAt), [completedAt]);

  const statusMeta = runBadgeMeta(run, Boolean(runFetchError));
  const currentStageText = activeRun
    ? stageLabel(activeRun.stage, phase, activeRun.status)
    : run
      ? stageLabel(run.stage, phase, run.status)
      : "Ready when you are";

  const hasDeterminateProgress =
    activeRun?.progress != null && Number.isFinite(activeRun.progress);
  const progressPct = hasDeterminateProgress
    ? Math.min(
        100,
        Math.max(
          0,
          activeRun!.progress! <= 1
            ? activeRun!.progress! * 100
            : activeRun!.progress!,
        ),
      )
    : null;

  const isPreliminaryPhase =
    isRunActive && (phase === "phase1_ready" || phase === "phase2_enriching");

  const sourceStats = useMemo(() => {
    if (run?.source_stats?.length) return run.source_stats;
    if (run?.sources?.length) {
      const bySource = new Map<string, SourceRunStat>();
      run.sources.forEach((stat) => {
        const name = sourceName(stat);
        const current = bySource.get(name);
        const statuses = [current?.status, stat.status].filter(Boolean);
        const mixedFailure =
          statuses.includes("failed") &&
          statuses.some((status) => status !== "failed");
        bySource.set(name, {
          source: name,
          status:
            mixedFailure || current?.status === "partial" ? "partial" : stat.status,
          jobs_found: (current?.jobs_found ?? 0) + (stat.jobs_found ?? 0),
          jobs_persisted:
            (current?.jobs_persisted ?? 0) + (stat.jobs_persisted ?? 0),
          error_summary: current?.error_summary ?? stat.error_summary,
          cached: current?.cached || stat.cached,
        });
      });
      return Array.from(bySource.values());
    }
    return Object.entries(run?.source_counts ?? jobsMeta?.source_counts ?? {}).map(
      ([source, count]): SourceRunStat => ({
        source,
        status: "success",
        normalized_count: count,
      }),
    );
  }, [jobsMeta?.source_counts, run?.source_counts, run?.source_stats, run?.sources]);

  function renderStatusIcon() {
    if (runFetchError || run?.status === "failed") {
      return <AlertTriangle className="size-4 text-danger-fg" aria-hidden="true" />;
    }
    if (run?.status === "partial") {
      return <AlertTriangle className="size-4 text-warning-fg" aria-hidden="true" />;
    }
    if (isRunActive) {
      return <RefreshCw className="size-4 animate-spin text-primary" aria-hidden="true" />;
    }
    if (run?.status === "success") {
      return <CheckCircle2 className="size-4 text-success-fg" aria-hidden="true" />;
    }
    return <Clock3 className="size-4 text-muted-foreground" aria-hidden="true" />;
  }

  return (
    <AppShell>
      {/* Compact wayfinding header */}
      <section className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-xl font-semibold tracking-[-0.02em] text-foreground">
              Overview
            </h1>
            {isPreliminaryPhase && (
              <Badge variant="secondary">Preliminary ranking</Badge>
            )}
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {isRunActive ? (
              currentStageText
            ) : freshness && completedAt ? (
              <>
                Ranked{" "}
                <time dateTime={completedAt} title={freshness.absolute}>
                  {freshness.relative}
                </time>
                {!loading && ` · ${totalRanked} roles`}
              </>
            ) : runFetchError ? (
              "Search status unavailable"
            ) : (
              "Ready to rank roles for your profile"
            )}
          </p>
        </div>
        <Button
          type="button"
          size="default"
          className="h-9 rounded-xl px-4"
          onClick={handleTriggerRun}
          disabled={loading || triggering || isRunActive || !token}
        >
          {needsResume ? (
            <Target data-icon="inline-start" aria-hidden="true" />
          ) : (
            <RefreshCw
              className={triggering || isRunActive ? "animate-spin" : ""}
              data-icon="inline-start"
              aria-hidden="true"
            />
          )}
          {needsResume
            ? "Finish profile"
            : triggering
              ? "Starting…"
              : isRunActive
                ? "Refreshing…"
                : "Refresh matches"}
        </Button>
      </section>

      {/* Mobile compact summary chips — keeps Best matches above the fold */}
      <section
        aria-label="Summary metrics"
        className="mt-3 flex flex-wrap items-center gap-2 sm:hidden"
      >
        <span className="inline-flex items-center gap-1.5 rounded-full border border-border/75 bg-card px-3 py-1 text-xs font-medium text-foreground">
          <BriefcaseBusiness className="size-3.5 text-primary" aria-hidden="true" />
          <span className="tabular-nums">{loading ? "—" : totalRanked}</span>
          <span className="text-muted-foreground">ranked</span>
        </span>
        <span className="inline-flex items-center gap-1.5 rounded-full border border-border/75 bg-card px-3 py-1 text-xs font-medium text-foreground">
          <Target className="size-3.5 text-success-fg" aria-hidden="true" />
          <span className="tabular-nums">{loading ? "—" : strongMatches}</span>
          <span className="text-muted-foreground">
            strong ({SCORE_BANDS.STRONG_MIN}%+)
          </span>
        </span>
        {runFetchError ? (
          <button
            type="button"
            onClick={() => void refreshRun()}
            disabled={isLoadingRun}
            className="focus-ring inline-flex min-h-7 items-center gap-1.5 rounded-full border border-danger-border bg-danger-bg px-3 py-1 text-xs font-medium text-danger-fg"
          >
            <AlertTriangle className="size-3.5" aria-hidden="true" />
            Status unavailable · Retry
          </button>
        ) : (
          <Badge variant={statusMeta.variant} className="py-1">
            {statusMeta.label}
          </Badge>
        )}
      </section>

      {/* Error banners with recovery */}
      {jobsError && (
        <ErrorBanner
          className="mt-4"
          message={jobsError.message}
          detail={jobsError.detail}
          onRetry={() => void loadDashboardData()}
          retrying={loading}
        />
      )}

      {runError && (
        <ErrorBanner
          className="mt-4"
          title="Search couldn’t finish"
          message={runError.message}
          detail={runError.detail}
          onRetry={needsResume ? undefined : () => void triggerRun()}
          retryLabel="Try search again"
          retrying={triggering}
        />
      )}

      {/* Active run progress panel — single polite live status line & honest indeterminate/determinate bar */}
      {isRunActive && activeRun && (
        <section
          aria-label="Active search progress"
          className="surface-panel mt-4 overflow-hidden p-4 sm:p-5"
        >
          <div className="flex items-start justify-between gap-4">
            <div className="flex min-w-0 items-start gap-3">
              <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-primary/10 text-primary">
                <RefreshCw className="size-4 animate-spin" aria-hidden="true" />
              </span>
              <div className="min-w-0">
                <p
                  aria-live="polite"
                  aria-atomic="true"
                  className="text-sm font-semibold text-foreground"
                >
                  {currentStageText}
                </p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {elapsedSeconds > 0
                    ? `${formatElapsed(elapsedSeconds)} elapsed · usually 3–5 min. Safe to leave this page.`
                    : "Usually takes 3–5 min. Safe to leave this page."}
                </p>
              </div>
            </div>
            <span className="shrink-0 text-xs font-semibold tabular-nums text-primary">
              {progressPct != null
                ? `${Math.round(progressPct)}%`
                : formatElapsed(elapsedSeconds)}
            </span>
          </div>
          <div
            role="progressbar"
            aria-label="Search progress"
            aria-valuemin={0}
            aria-valuemax={100}
            {...(progressPct != null
              ? { "aria-valuenow": Math.round(progressPct) }
              : {})}
            className="relative mt-3.5 h-1.5 overflow-hidden rounded-full bg-muted"
          >
            {progressPct != null ? (
              <div
                className="h-full rounded-full bg-primary transition-[width] duration-500"
                style={{ width: `${progressPct}%` }}
              />
            ) : (
              <div className="h-full w-2/5 animate-pulse rounded-full bg-primary/80" />
            )}
          </div>
        </section>
      )}

      {/* Partial coverage warning using semantic tokens */}
      {run?.status === "partial" && !isRunActive && (
        <div
          role="status"
          className="mt-4 flex flex-col gap-3 rounded-2xl border border-warning-border bg-warning-bg px-4 py-3 text-sm text-warning-fg sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <div>
              <p className="font-medium">Some job sources couldn’t be refreshed.</p>
              <p className="mt-0.5 text-xs opacity-90">
                Available matches are shown below. Check source coverage for details.
              </p>
            </div>
          </div>
          {!needsResume && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void triggerRun()}
              disabled={triggering || isRunActive}
              className="shrink-0 border-warning-border bg-background text-foreground hover:bg-muted"
            >
              <RefreshCw className="size-3.5" aria-hidden="true" />
              Refresh
            </Button>
          )}
        </div>
      )}

      {/* Cached or stale explanation with inline Refresh */}
      {!isRunActive && (run?.cached || run?.stale) && (
        <div
          role="status"
          className="mt-4 flex flex-col gap-3 rounded-2xl border border-warning-border bg-warning-bg px-4 py-3 text-sm text-warning-fg sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="flex items-start gap-2.5">
            <Clock3 className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <div>
              <p className="font-medium">
                {run.stale ? "These matches may be out of date." : "Showing cached results from a recent search."}
              </p>
              <p className="mt-0.5 text-xs opacity-90">
                {run.stale
                  ? "New roles may have been posted since your last refresh."
                  : "Some job sources reused recent cached listings to respond faster."}
                {freshness && ` Last updated ${freshness.relative}.`}
              </p>
            </div>
          </div>
          {!needsResume && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void triggerRun()}
              disabled={triggering || isRunActive}
              className="shrink-0 border-warning-border bg-background text-foreground hover:bg-muted"
            >
              <RefreshCw className="size-3.5" aria-hidden="true" />
              Refresh now
            </Button>
          )}
        </div>
      )}

      {/* Desktop / tablet stat cards */}
      <section
        aria-label="Search summary"
        className="mt-5 hidden gap-3 sm:grid sm:grid-cols-3"
      >
        <div className="surface-panel p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">Ranked roles</span>
            <BriefcaseBusiness className="size-4 text-primary" aria-hidden="true" />
          </div>
          <p className="mt-2 text-2xl font-semibold tracking-[-0.02em] tabular-nums">
            {loading ? "—" : totalRanked}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            From your latest completed search
          </p>
        </div>

        <div className="surface-panel p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted-foreground">Strong matches</span>
            <Target className="size-4 text-success-fg" aria-hidden="true" />
          </div>
          <p className="mt-2 text-2xl font-semibold tracking-[-0.02em] tabular-nums">
            {loading ? "—" : strongMatches}
          </p>
          <div className="mt-1 flex items-center justify-between gap-2">
            <p className="text-xs text-muted-foreground">
              {SCORE_BANDS.STRONG_MIN}% match or better
            </p>
            <HowMatchingWorksPopover iconOnly triggerLabel="How scores work" />
          </div>
        </div>

        <div className="surface-panel p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">Search status</span>
            {renderStatusIcon()}
          </div>
          <div className="mt-2.5 flex flex-wrap items-center gap-2">
            <Badge variant={statusMeta.variant}>{statusMeta.label}</Badge>
            {runFetchError && (
              <button
                type="button"
                onClick={() => void refreshRun()}
                disabled={isLoadingRun}
                className="focus-ring inline-flex min-h-7 items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-link underline underline-offset-4 hover:opacity-85"
              >
                <RotateCcw className="size-3" aria-hidden="true" />
                {isLoadingRun ? "Retrying…" : "Retry"}
              </button>
            )}
            {run?.cached && !runFetchError && (
              <Badge variant="warning" title="Some sources used recently cached job data.">
                From cache
              </Badge>
            )}
            {run?.stale && !runFetchError && (
              <Badge variant="warning" title="Listings may have changed since this run finished.">
                May be stale
              </Badge>
            )}
          </div>
          <p className="mt-2 flex items-center gap-1.5 text-xs text-muted-foreground">
            <Clock3 className="size-3.5 shrink-0" aria-hidden="true" />
            {runFetchError ? (
              <span>Couldn’t verify latest run status</span>
            ) : isRunActive ? (
              <span className="truncate">{currentStageText}</span>
            ) : freshness && completedAt ? (
              <time dateTime={completedAt} title={freshness.absolute}>
                Ranked {freshness.relative}
              </time>
            ) : (
              <span>Ready when you are</span>
            )}
          </p>
        </div>
      </section>

      {/* Best matches — front and center above the fold */}
      <section className="mt-6">
        <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold tracking-[-0.02em] text-foreground sm:text-lg">
              Best matches
            </h2>
            <p className="mt-0.5 text-xs text-muted-foreground sm:text-sm">
              Top roles aligned with your resume and preferences.
            </p>
          </div>
          <Link
            href="/jobs"
            className="focus-ring hidden items-center gap-1 rounded-lg px-1.5 py-1 text-sm font-medium text-link underline-offset-4 hover:underline sm:inline-flex"
          >
            View all matches
            <ArrowRight className="size-4" aria-hidden="true" />
          </Link>
        </div>

        {/* Non-disruptive Phase 1 / Phase 2 refined rankings pill */}
        {pendingResultsUpdate && jobs.length > 0 && (
          <div
            role="status"
            aria-live="polite"
            className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-primary/25 bg-primary/8 px-3.5 py-2.5"
          >
            <div className="flex items-center gap-2 text-xs font-medium text-foreground sm:text-sm">
              <Sparkles className="size-4 shrink-0 text-primary" aria-hidden="true" />
              <span>
                {phase === "phase1_ready"
                  ? "Preliminary rankings ready"
                  : "Rankings refined"}
                {pendingResultsCount != null
                  ? ` · ${pendingResultsCount} roles ready`
                  : ""}
              </span>
            </div>
            <Button
              type="button"
              size="sm"
              onClick={() => void handleShowUpdatedMatches()}
              disabled={refreshingMatches}
              className="rounded-xl"
            >
              {refreshingMatches ? "Updating…" : "Show updated matches"}
            </Button>
          </div>
        )}

        <div className="space-y-3">
          {loading &&
            Array.from({ length: 3 }).map((_, index) => (
              <div
                key={index}
                className="h-36 animate-pulse rounded-2xl border border-border/70 bg-card/60"
              />
            ))}
          {!loading &&
            jobs.slice(0, 5).map((job) => (
              <JobCard key={job.id} job={job} compact token={token} />
            ))}
          {!loading && jobs.length === 0 && (
            <div className="surface-panel px-6 py-10 text-center">
              <span className="mx-auto grid size-12 place-items-center rounded-2xl bg-secondary text-primary">
                <Target className="size-5" aria-hidden="true" />
              </span>
              <h3 className="mt-4 text-base font-semibold">
                Your first shortlist starts here
              </h3>
              <p className="mx-auto mt-1 max-w-md text-sm leading-6 text-muted-foreground">
                {needsResume
                  ? "Add your resume and preferences before starting your first search."
                  : "Run a search to rank roles aligned with your background, skills, and employer preferences."}
              </p>
              <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
                <Button
                  className="rounded-xl"
                  onClick={handleTriggerRun}
                  disabled={loading || triggering || isRunActive || !token}
                >
                  {needsResume ? "Add your resume" : "Refresh matches"}
                </Button>
                <Link
                  href="/jobs?scope=catalog&sort=top_companies"
                  className={buttonVariants({
                    variant: "outline",
                    className: "rounded-xl",
                  })}
                >
                  <Globe className="size-4" aria-hidden="true" />
                  {catalogTotal != null && catalogTotal > 0
                    ? `Browse All Jobs Catalog (${catalogTotal.toLocaleString()})`
                    : "Browse All Jobs Catalog"}
                  <ArrowRight className="size-3.5" aria-hidden="true" />
                </Link>
              </div>
            </div>
          )}
        </div>

        <Link
          href="/jobs"
          className="focus-ring mt-4 flex min-h-10 items-center justify-center gap-1 rounded-xl text-sm font-medium text-link underline-offset-4 hover:underline sm:hidden"
        >
          View all matches
          <ArrowRight className="size-4" aria-hidden="true" />
        </Link>
      </section>

      {/* Source coverage — secondary detail below matches */}
      {sourceStats.length > 0 && (
        <section className="surface-panel mt-6 p-4 sm:p-5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <DatabaseZap className="size-4 text-primary" aria-hidden="true" />
              <h2 className="text-sm font-semibold text-foreground">
                Source coverage
              </h2>
            </div>
            <span className="text-xs text-muted-foreground">
              {sourceStats.length} {sourceStats.length === 1 ? "source" : "sources"}
            </span>
          </div>
          <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
            {sourceStats.map((stat, index) => {
              const failed =
                stat.status === "failed" ||
                (!stat.status && Boolean(stat.error || stat.error_summary));
              const partial = stat.status === "partial";
              const cached = stat.status === "cached" || Boolean(stat.cached);
              const count =
                stat.jobs_persisted ??
                stat.deduped_count ??
                stat.normalized_count ??
                stat.jobs_found ??
                stat.raw_count;
              const empty = !failed && !partial && !cached && (count ?? 0) === 0;

              const statusText = failed
                ? "Unavailable"
                : partial
                  ? "Partial results"
                  : cached
                    ? "From cache"
                    : empty
                      ? "No new roles"
                      : "Up to date";

              const statusTone = failed
                ? "text-danger-fg"
                : partial || cached
                  ? "text-warning-fg"
                  : empty
                    ? "text-muted-foreground"
                    : "text-success-fg";

              return (
                <div
                  key={`${sourceName(stat)}-${index}`}
                  className="rounded-xl border border-border/70 bg-muted/30 px-3 py-2.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-xs font-semibold capitalize text-foreground">
                      {sourceName(stat)}
                    </span>
                    <span className={`shrink-0 text-xs font-medium ${statusTone}`}>
                      {statusText}
                    </span>
                  </div>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {failed
                      ? humanSourceError(stat)
                      : `${count ?? 0} ${count === 1 ? "role" : "roles"} found${partial ? " · some searches skipped" : ""}`}
                  </p>
                </div>
              );
            })}
          </div>
        </section>
      )}
    </AppShell>
  );
}
