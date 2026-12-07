"use client";

import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useSession } from "next-auth/react";
import { Download, Search, SlidersHorizontal, Sparkles } from "lucide-react";
import AppShell from "@/components/app-shell";
import JobCard from "@/components/job-card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api } from "@/lib/api";
import { saveDownload } from "@/lib/desktop";
import type {
  Job,
  JobDetail,
  JobFeedbackReason,
  JobFeedbackValue,
  JobListParams,
  JobsResponse,
} from "@/types";

type ScoreFilter = "all" | "excellent" | "strong";
type SortOption = NonNullable<JobListParams["sort"]>;
type Density = "comfortable" | "compact";

const jobsRunCache = new Map<string, JobsResponse>();
const jobDetailCache = new Map<string, JobDetail>();
const CLIENT_FILTER_MAX_TOTAL = 200;

function scoreFromFilter(filter: ScoreFilter) {
  if (filter === "excellent") return 80;
  if (filter === "strong") return 65;
  return undefined;
}

function filterFromScore(score: string | null): ScoreFilter {
  if (score === "80") return "excellent";
  if (score === "65") return "strong";
  return "all";
}

function JobsPageContent() {
  const { data: session } = useSession();
  const token = (session as { accessToken?: string })?.accessToken ?? "";
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  const page = Math.max(1, Number(searchParams.get("page")) || 1);
  const urlQuery = searchParams.get("q") ?? "";
  const scoreFilter = filterFromScore(searchParams.get("min_score"));
  const sortParam = searchParams.get("sort");
  const sort: SortOption = sortParam === "newest" || sortParam === "company" ? sortParam : "match";
  const source = searchParams.get("source") ?? "";
  const density: Density = searchParams.get("density") === "compact" ? "compact" : "comfortable";

  const [jobs, setJobs] = useState<Job[]>([]);
  const [allJobsRun, setAllJobsRun] = useState<JobsResponse | null>(null);
  const [total, setTotal] = useState(0);
  const [query, setQuery] = useState(urlQuery);
  const [sourceCounts, setSourceCounts] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [tracked, setTracked] = useState<Set<string>>(new Set());
  const [trackingId, setTrackingId] = useState<string | null>(null);
  const [feedbackId, setFeedbackId] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [expandedJobId, setExpandedJobId] = useState<string | null>(null);
  const [details, setDetails] = useState<Record<string, JobDetail>>(() => {
    if (!token) return {};
    const prefix = `${token}:`;
    const initial: Record<string, JobDetail> = {};
    jobDetailCache.forEach((val, key) => {
      if (key.startsWith(prefix)) initial[key.slice(prefix.length)] = val;
    });
    return initial;
  });
  const [detailLoadingId, setDetailLoadingId] = useState<string | null>(null);
  const [detailErrors, setDetailErrors] = useState<Record<string, string>>({});
  const [hiddenJobIds, setHiddenJobIds] = useState<Set<string>>(new Set());
  const [hiddenJob, setHiddenJob] = useState<Job | null>(null);
  const limit = 25;
  const isClientFiltered =
    allJobsRun !== null && allJobsRun.total <= CLIENT_FILTER_MAX_TOTAL;

  const updateParams = useCallback((updates: Record<string, string | number | undefined>, resetPage = true) => {
    const next = new URLSearchParams(searchParams.toString());
    Object.entries(updates).forEach(([key, value]) => {
      if (value === undefined || value === "") next.delete(key);
      else next.set(key, String(value));
    });
    if (resetPage && !("page" in updates)) next.delete("page");
    const nextQuery = next.toString();
    router.replace(nextQuery ? `${pathname}?${nextQuery}` : pathname, { scroll: false });
  }, [pathname, router, searchParams]);

  useEffect(() => {
    if (urlQuery !== query) setQuery(urlQuery);
    // Only synchronize when the URL's query itself changes, not other filters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [urlQuery]);

  useEffect(() => {
    if (query.trim() === urlQuery) return;
    const timeout = setTimeout(() => updateParams({ q: query.trim() }), 350);
    return () => clearTimeout(timeout);
    // updateParams intentionally reflects the latest URL snapshot.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query]);

  useEffect(() => {
    if (!token) return;
    let active = true;
    api.applications
      .list(token)
      .then((applications) => {
        if (!active) return;
        setTracked(
          new Set(
            applications
              .map((application) => application.job_id)
              .filter((jobId): jobId is string => Boolean(jobId)),
          ),
        );
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [token]);

  // Initial / run-level fetch: fetch up to 200 cards once for instant 0ms client-side filtering.
  useEffect(() => {
    if (!token) return;
    const controller = new AbortController();
    let active = true;
    const latestKey = `${token}:latest`;
    const cachedLatest = jobsRunCache.get(latestKey);
    if (cachedLatest && cachedLatest.total <= CLIENT_FILTER_MAX_TOTAL) {
      setAllJobsRun(cachedLatest);
      setSourceCounts(cachedLatest.source_counts ?? {});
      setLoading(false);
    } else {
      setLoading(true);
    }
    setError("");

    api.jobs
      .list(token, { page: 1, limit: CLIENT_FILTER_MAX_TOTAL, sort: "match" }, { signal: controller.signal })
      .then((response) => {
        if (!active) return;
        if (response.run_id) {
          jobsRunCache.set(`${token}:${response.run_id}`, response);
        }
        jobsRunCache.set(latestKey, response);
        setAllJobsRun(response);
        if (response.source_counts) {
          setSourceCounts(response.source_counts);
        }
        if (response.total <= CLIENT_FILTER_MAX_TOTAL) {
          setJobs(response.jobs);
          setTotal(response.total);
        }
      })
      .catch((err) => {
        if (!active || controller.signal.aborted) return;
        if (err instanceof DOMException && err.name === "AbortError") return;
        setError("We couldn’t load these matches from the server. Please try again.");
      })
      .finally(() => {
        if (active && !controller.signal.aborted) setLoading(false);
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [token]);

  // Server-side fallback only when total > 200
  useEffect(() => {
    if (!token || !allJobsRun || allJobsRun.total <= CLIENT_FILTER_MAX_TOTAL) return;
    const controller = new AbortController();
    let active = true;
    setLoading(true);
    setError("");
    setExpandedJobId(null);
    setHiddenJobIds(new Set());
    setHiddenJob(null);
    api.jobs
      .list(
        token,
        {
          page,
          limit,
          q: urlQuery.trim() || undefined,
          min_score: scoreFromFilter(scoreFilter),
          source: source || undefined,
          sort,
        },
        { signal: controller.signal },
      )
      .then((response) => {
        if (!active) return;
        setJobs(response.jobs);
        setTotal(response.total);
        if (response.source_counts) {
          setSourceCounts((current) => ({ ...current, ...response.source_counts }));
        }
      })
      .catch((err) => {
        if (!active || controller.signal.aborted) return;
        if (err instanceof DOMException && err.name === "AbortError") return;
        setError("We couldn’t load these matches from the server. Please try again.");
      })
      .finally(() => {
        if (active && !controller.signal.aborted) setLoading(false);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [allJobsRun, page, scoreFilter, sort, source, token, urlQuery]);

  const prefetchDetail = useCallback(
    (jobId: string) => {
      const cacheKey = `${token}:${jobId}`;
      if (!token || jobDetailCache.has(cacheKey)) return;
      api.jobs
        .get(token, jobId)
        .then((detail) => {
          jobDetailCache.set(cacheKey, detail);
          setDetails((current) =>
            current[jobId] ? current : { ...current, [jobId]: detail },
          );
        })
        .catch(() => undefined);
    },
    [token],
  );

  const sourceOptions = useMemo(() => Object.entries(sourceCounts).sort(([a], [b]) => a.localeCompare(b)), [sourceCounts]);

  const trackJob = useCallback(async (job: Job) => {
    if (trackingId) return;
    setTrackingId(job.id);
    setError("");
    try {
      await api.applications.create(token, {
        job_id: job.id,
        company: job.company,
        title: job.title,
        status: "interested",
      });
      setTracked((current) => new Set(current).add(job.id));
    } catch {
      setError("We couldn’t add that role to your tracker.");
    } finally {
      setTrackingId(null);
    }
  }, [token, trackingId]);

  const exportJobs = useCallback(async () => {
    if (!token || exporting) return;
    setExporting(true);
    setError("");
    try {
      const { blob, filename } = await api.jobs.exportCsv(token);
      await saveDownload(blob, filename);
    } catch {
      setError("We couldn’t export your matches. Please try again.");
    } finally {
      setExporting(false);
    }
  }, [exporting, token]);

  const submitFeedback = useCallback(async (
    job: Job,
    value: JobFeedbackValue,
    reason?: JobFeedbackReason,
  ) => {
    if (!token || feedbackId) return;
    setFeedbackId(job.id);
    setError("");
    try {
      const isUntoggle = job.feedback?.value === value;
      if (isUntoggle) {
        await api.jobs.clearFeedback(token, job.id);
      }
      const nextFeedback = isUntoggle
        ? null
        : await api.jobs.feedback(token, job.id, value, reason);
      const applyFeedback = (items: Job[]) =>
        items.map((item) => (item.id === job.id ? { ...item, feedback: nextFeedback } : item));
      setJobs(applyFeedback);
      setAllJobsRun((current) => {
        if (!current) return current;
        const updated = { ...current, jobs: applyFeedback(current.jobs) };
        jobsRunCache.set(`${token}:latest`, updated);
        if (updated.run_id) jobsRunCache.set(`${token}:${updated.run_id}`, updated);
        return updated;
      });
      if (!isUntoggle && value === "not_relevant") {
        setHiddenJobIds((current) => new Set(current).add(job.id));
        setHiddenJob(job);
      } else if (isUntoggle && value === "not_relevant") {
        setHiddenJobIds((current) => {
          const next = new Set(current);
          next.delete(job.id);
          return next;
        });
        if (hiddenJob?.id === job.id) {
          setHiddenJob(null);
        }
      }
    } catch {
      setError("We couldn’t save that match feedback.");
    } finally {
      setFeedbackId(null);
    }
  }, [feedbackId, token]);

  const undoHiddenJob = useCallback(async () => {
    if (!token || !hiddenJob || feedbackId) return;
    const job = hiddenJob;
    setFeedbackId(job.id);
    setError("");
    try {
      await api.jobs.clearFeedback(token, job.id);
      const clearItemFeedback = (items: Job[]) =>
        items.map((item) => (item.id === job.id ? { ...item, feedback: null } : item));
      setJobs(clearItemFeedback);
      setAllJobsRun((current) => {
        if (!current) return current;
        const updated = { ...current, jobs: clearItemFeedback(current.jobs) };
        jobsRunCache.set(`${token}:latest`, updated);
        if (updated.run_id) jobsRunCache.set(`${token}:${updated.run_id}`, updated);
        return updated;
      });
      setHiddenJobIds((current) => {
        const next = new Set(current);
        next.delete(job.id);
        return next;
      });
      setHiddenJob(null);
    } catch {
      setError("We couldn’t undo that feedback. Please try again.");
    } finally {
      setFeedbackId(null);
    }
  }, [feedbackId, hiddenJob, token]);

  const toggleDetails = useCallback(async (job: Job) => {
    if (expandedJobId === job.id) {
      setExpandedJobId(null);
      return;
    }
    setExpandedJobId(job.id);
    if (details[job.id] || detailLoadingId === job.id) return;
    setDetailLoadingId(job.id);
    setDetailErrors((current) => ({ ...current, [job.id]: "" }));
    try {
      const detail = await api.jobs.get(token, job.id);
      jobDetailCache.set(`${token}:${job.id}`, detail);
      setDetails((current) => ({ ...current, [job.id]: detail }));
    } catch {
      setDetailErrors({
        [job.id]: "We couldn’t load this match explanation. Try again.",
      });
    } finally {
      setDetailLoadingId(null);
    }
  }, [detailLoadingId, details, expandedJobId, token]);

  const filteredClientJobs = useMemo(() => {
    if (!isClientFiltered || !allJobsRun) return null;
    const minScore = scoreFromFilter(scoreFilter);
    const qLower = query.trim().toLowerCase();
    const sourceLower = source.trim().toLowerCase();
    const filtered = allJobsRun.jobs.filter((job) => {
      if (hiddenJobIds.has(job.id)) return false;
      if (minScore !== undefined && (job.final_score ?? 0) < minScore) return false;
      if (sourceLower && (job.site ?? "").toLowerCase() !== sourceLower) return false;
      if (qLower) {
        const hay = `${job.title ?? ""} ${job.company ?? ""} ${job.location ?? ""}`.toLowerCase();
        if (!hay.includes(qLower)) return false;
      }
      return true;
    });
    const sorted = [...filtered].sort((a, b) => {
      if (sort === "newest") {
        const da = a.date_posted ?? "";
        const db = b.date_posted ?? "";
        if (da !== db) return db.localeCompare(da);
        return (b.final_score ?? 0) - (a.final_score ?? 0);
      }
      if (sort === "company") {
        const ca = (a.company ?? "").trim().toLowerCase();
        const cb = (b.company ?? "").trim().toLowerCase();
        if (!ca && cb) return 1;
        if (ca && !cb) return -1;
        if (ca !== cb) return ca.localeCompare(cb);
        return (b.final_score ?? 0) - (a.final_score ?? 0);
      }
      const diff = (b.final_score ?? 0) - (a.final_score ?? 0);
      if (diff !== 0) return diff;
      return (b.date_posted ?? "").localeCompare(a.date_posted ?? "");
    });
    return sorted;
  }, [allJobsRun, hiddenJobIds, isClientFiltered, query, scoreFilter, sort, source]);

  const effectiveTotal = filteredClientJobs ? filteredClientJobs.length : total;
  const totalPages = Math.max(1, Math.ceil(effectiveTotal / limit));
  const visibleJobs = useMemo(() => {
    if (filteredClientJobs) {
      const start = (page - 1) * limit;
      return filteredClientJobs.slice(start, start + limit);
    }
    return jobs.filter((job) => !hiddenJobIds.has(job.id));
  }, [filteredClientJobs, hiddenJobIds, jobs, limit, page]);

  return (
    <AppShell>
      <section className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <div className="mb-3 inline-flex items-center gap-2 rounded-full border border-primary/10 bg-primary/7 px-3 py-1.5 text-xs font-medium text-primary">
            <Sparkles className="size-3.5" />
            Ranked for you
          </div>
          <h1 className="page-title">Your matches</h1>
          <p className="page-copy">Search every ranked role, save the promising ones, skip the noise.</p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <p className="text-sm font-medium text-muted-foreground">
            <span className="text-foreground tabular-nums">{effectiveTotal}</span> ranked roles
          </p>
          <div className="flex items-center gap-1 rounded-xl bg-muted/70 p-1" aria-label="Result density">
            {([
              ["comfortable", "Comfortable"],
              ["compact", "Compact"],
            ] as const).map(([value, label]) => (
              <button
                key={value}
                type="button"
                aria-pressed={density === value}
                onClick={() => updateParams({ density: value === "comfortable" ? undefined : value }, false)}
                className={density === value
                  ? "min-h-9 rounded-lg bg-white px-3 text-xs font-medium text-foreground shadow-sm dark:bg-card"
                  : "min-h-9 rounded-lg px-3 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"}
              >
                {label}
              </button>
            ))}
          </div>
          <Button
            variant="outline"
            className="min-h-10 rounded-xl"
            onClick={exportJobs}
            disabled={!token || total === 0 || exporting}
          >
            <Download className="size-4" />
            {exporting ? "Exporting…" : "Export CSV"}
          </Button>
        </div>
      </section>

      <section className="surface-panel mt-7 p-3 sm:p-4">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center">
          <label className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <span className="sr-only">Search all matches</span>
            <Input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search every role, company, or location"
              className="h-10 rounded-xl border-transparent bg-muted/70 pl-9 shadow-none focus-visible:bg-white dark:focus-visible:bg-card"
            />
          </label>

          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1 rounded-xl bg-muted/70 p-1" aria-label="Match quality filter">
              {([
                ["all", "All"],
                ["excellent", "80%+"],
                ["strong", "65%+"],
              ] as const).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  onClick={() => updateParams({ min_score: scoreFromFilter(value) })}
                  aria-pressed={scoreFilter === value}
                  className={scoreFilter === value
                    ? "min-h-10 rounded-lg bg-white px-3 text-xs font-medium text-foreground shadow-sm dark:bg-card"
                    : "min-h-10 rounded-lg px-3 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"}
                >
                  {label}
                </button>
              ))}
            </div>
            {sourceOptions.length > 1 && (
              <label className="flex h-10 items-center gap-2 rounded-xl border border-border/80 bg-white px-3 text-xs font-medium text-muted-foreground dark:bg-card">
                <span className="sr-only">Source</span>
                <select
                  value={source}
                  onChange={(event) => updateParams({ source: event.target.value })}
                  className="h-full max-w-32 bg-transparent py-0 leading-none text-foreground outline-none"
                >
                  <option value="">All sources</option>
                  {sourceOptions.map(([name, count]) => (
                    <option key={name} value={name}>{name} ({count})</option>
                  ))}
                </select>
              </label>
            )}
            <label className="flex h-10 items-center gap-2 rounded-xl border border-border/80 bg-white px-3 text-xs font-medium text-muted-foreground dark:bg-card">
              <SlidersHorizontal className="size-3.5 shrink-0" />
              <span className="sr-only leading-none sm:not-sr-only">Sort</span>
              <select
                value={sort}
                onChange={(event) => updateParams({ sort: event.target.value === "match" ? undefined : event.target.value })}
                className="h-full bg-transparent py-0 leading-none text-foreground outline-none"
              >
                <option value="match">Best match</option>
                <option value="newest">Newest</option>
                <option value="company">Company</option>
              </select>
            </label>
          </div>
        </div>
      </section>

      {error && (
        <div role="alert" className="mt-5 rounded-xl border border-destructive/20 bg-destructive/5 px-4 py-3 text-sm text-destructive">
          {error}
        </div>
      )}

      {hiddenJob && (
        <div className="mt-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-primary/15 bg-primary/5 px-4 py-3 text-sm">
          <p>
            <span className="font-medium">Feedback saved.</span> {hiddenJob.title} is hidden for this view.
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-10 rounded-xl"
            disabled={feedbackId === hiddenJob.id}
            onClick={() => void undoHiddenJob()}
          >
            Undo
          </Button>
        </div>
      )}

      <section className={`mt-5 ${density === "compact" ? "space-y-1.5" : "space-y-4"}`} aria-live="polite" aria-busy={loading}>
        {loading && Array.from({ length: 5 }).map((_, index) => (
          <div
            key={index}
            className={`animate-pulse border border-border/70 bg-white/60 dark:bg-card/60 ${
              density === "compact" ? "h-12 rounded-xl" : "h-48 rounded-2xl"
            }`}
          />
        ))}
        {!loading && visibleJobs.map((job) => (
          <div
            key={job.id}
            onMouseEnter={() => prefetchDetail(job.id)}
            onFocus={() => prefetchDetail(job.id)}
          >
            <JobCard
              job={job}
              dense={density === "compact"}
            tracked={tracked.has(job.id)}
            tracking={trackingId === job.id}
            onTrack={trackJob}
            token={token}
            feedback={job.feedback?.value}
            feedbacking={feedbackId === job.id}
            onFeedback={submitFeedback}
            expanded={expandedJobId === job.id}
            detail={details[job.id]}
            detailLoading={detailLoadingId === job.id}
            detailError={detailErrors[job.id]}
            onToggleDetails={toggleDetails}
          />
          </div>
        ))}
        {!loading && visibleJobs.length === 0 && (
          <div className="surface-panel px-6 py-14 text-center">
            <span className="mx-auto grid size-12 place-items-center rounded-2xl bg-secondary text-primary">
              <Search className="size-5" />
            </span>
            <h2 className="mt-4 font-semibold">
              {jobs.length ? "All matches are hidden for this view" : "No matches in this view"}
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">
              {jobs.length ? "Undo feedback to restore a hidden role." : "Try a broader search or reset the match filters."}
            </p>
            <Button
              variant="outline"
              className="mt-5 min-h-10 rounded-xl"
              onClick={() => {
                if (jobs.length && hiddenJob) {
                  void undoHiddenJob();
                  return;
                }
                setQuery("");
                router.replace(pathname, { scroll: false });
              }}
            >
              {jobs.length ? "Undo feedback" : "Clear filters"}
            </Button>
          </div>
        )}
      </section>

      <footer className="mt-7 flex items-center justify-between border-t border-border/70 pt-5">
        <p className="text-sm text-muted-foreground">
          Page <span className="font-medium text-foreground">{page}</span> of {totalPages}
        </p>
        <div className="flex gap-2">
          <Button
            variant="outline"
            className="rounded-xl"
            onClick={() => updateParams({ page: Math.max(1, page - 1) }, false)}
            disabled={page === 1 || loading}
          >
            Previous
          </Button>
          <Button
            variant="outline"
            className="rounded-xl"
            onClick={() => updateParams({ page: page + 1 }, false)}
            disabled={page >= totalPages || loading}
          >
            Next
          </Button>
        </div>
      </footer>
    </AppShell>
  );
}

export default function JobsPage() {
  return (
    <Suspense fallback={<div className="min-h-screen bg-background" />}>
      <JobsPageContent />
    </Suspense>
  );
}
