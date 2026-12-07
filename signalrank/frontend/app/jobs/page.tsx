"use client";

import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useSession } from "next-auth/react";
import {
  Download,
  EyeOff,
  Keyboard,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Sparkles,
  X,
} from "lucide-react";
import AppShell from "@/components/app-shell";
import JobCard, { JobDetailPanel } from "@/components/job-card";
import { useRunState } from "@/components/run-state-provider";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ErrorBanner } from "@/components/ui/error-banner";
import { Input } from "@/components/ui/input";
import { useToast } from "@/components/ui/toast";
import { api } from "@/lib/api";
import {
  getSafeExternalUrl,
  openExternalUrl,
  saveDownload,
} from "@/lib/desktop";
import {
  formatElapsed,
  formatRelativeTime,
  friendlyError,
  SCORE_BANDS,
  stageLabel,
  type FriendlyErrorResult,
} from "@/lib/ui-constants";
import { cn } from "@/lib/utils";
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
const DENSITY_STORAGE_KEY = "signalrank:matches-density";
const PAGE_LIMIT = 25;

const KEYBOARD_SHORTCUTS = [
  { key: "/", description: "Focus search bar" },
  { key: "j", description: "Select next role" },
  { key: "k", description: "Select previous role" },
  { key: "o", description: "Open selected role in a new tab" },
  { key: "t", description: "Save or unsave selected role to Tracker" },
  { key: "x", description: "Mark selected role as not a fit (with Undo)" },
  { key: "?", description: "Show or hide keyboard shortcuts" },
] as const;

function scoreFromFilter(filter: ScoreFilter): number | undefined {
  if (filter === "excellent") return SCORE_BANDS.EXCELLENT_MIN;
  if (filter === "strong") return SCORE_BANDS.STRONG_MIN;
  return undefined;
}

function filterFromScore(score: string | null): ScoreFilter {
  const numeric = score ? Number(score) : Number.NaN;
  if (numeric >= SCORE_BANDS.EXCELLENT_MIN) return "excellent";
  if (numeric >= SCORE_BANDS.STRONG_MIN) return "strong";
  return "all";
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest('[contenteditable="true"]'));
}

function MatchesSkeleton({ dense = false }: { dense?: boolean }) {
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-2">
          <div className="h-7 w-28 animate-pulse rounded-lg bg-muted" />
          <div className="h-4 w-52 animate-pulse rounded-lg bg-muted/80" />
        </div>
        <div className="flex items-center gap-2">
          <div className="h-9 w-40 animate-pulse rounded-xl bg-muted" />
          <div className="h-9 w-28 animate-pulse rounded-xl bg-muted" />
        </div>
      </div>
      <div className="h-14 w-full animate-pulse rounded-2xl bg-muted/70" />
      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(22rem,28rem)]">
        <div className={dense ? "space-y-1.5" : "space-y-3"}>
          {Array.from({ length: 5 }).map((_, index) => (
            <div
              key={index}
              className={cn(
                "animate-pulse border border-border/70 bg-card/60",
                dense ? "h-14 rounded-xl" : "h-40 rounded-2xl",
              )}
            />
          ))}
        </div>
        <div className="hidden h-96 animate-pulse rounded-2xl border border-border/70 bg-card/60 lg:block" />
      </div>
    </div>
  );
}

function JobsPageContent() {
  const { data: session } = useSession();
  const token = (session as { accessToken?: string } | null)?.accessToken ?? "";
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const { toast } = useToast();
  const {
    latestRun,
    activeRun,
    isRunActive,
    triggering,
    phase,
    elapsedSeconds,
    pendingResultsUpdate,
    pendingResultsCount,
    resultsVersion,
    triggerRun,
    acknowledgeResultsUpdate,
  } = useRunState();

  const page = Math.max(1, Number(searchParams.get("page")) || 1);
  const urlQuery = searchParams.get("q") ?? "";
  const scoreFilter = filterFromScore(searchParams.get("min_score"));
  const sortParam = searchParams.get("sort");
  const sort: SortOption =
    sortParam === "newest" || sortParam === "company" ? sortParam : "match";
  const source = searchParams.get("source") ?? "";
  const urlDensityParam = searchParams.get("density");

  const [storedDensity, setStoredDensity] = useState<Density>("comfortable");
  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(DENSITY_STORAGE_KEY);
      if (saved === "compact" || saved === "comfortable") {
        setStoredDensity(saved);
      }
    } catch {
      // Ignore storage access errors in private browsing contexts
    }
  }, []);

  const density: Density =
    urlDensityParam === "compact" || urlDensityParam === "comfortable"
      ? urlDensityParam
      : storedDensity;

  const [jobs, setJobs] = useState<Job[]>([]);
  const [allJobsRun, setAllJobsRun] = useState<JobsResponse | null>(null);
  const [total, setTotal] = useState(0);
  const [query, setQuery] = useState(urlQuery);
  const [sourceCounts, setSourceCounts] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<FriendlyErrorResult | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  const [tracked, setTracked] = useState<Set<string>>(new Set());
  const trackedAppIdsRef = useRef<Map<string, string>>(new Map());
  const [trackingId, setTrackingId] = useState<string | null>(null);
  const [feedbackId, setFeedbackId] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);

  const [showHidden, setShowHidden] = useState(false);
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);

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
  const [detailErrors, setDetailErrors] = useState<
    Record<string, FriendlyErrorResult>
  >({});

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const resultsHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const cardHeadingRefs = useRef<Map<string, HTMLButtonElement | null>>(
    new Map(),
  );
  const previousResultsVersionRef = useRef(resultsVersion);
  const pendingScrollFocusRef = useRef(false);

  const isClientFiltered =
    allJobsRun !== null && allJobsRun.total <= CLIENT_FILTER_MAX_TOTAL;

  const updateParams = useCallback(
    (
      updates: Record<string, string | number | undefined>,
      resetPage = true,
    ) => {
      const next = new URLSearchParams(searchParams.toString());
      Object.entries(updates).forEach(([key, value]) => {
        if (value === undefined || value === "") next.delete(key);
        else next.set(key, String(value));
      });
      if (resetPage && !("page" in updates)) next.delete("page");
      const nextQuery = next.toString();
      router.replace(nextQuery ? `${pathname}?${nextQuery}` : pathname, {
        scroll: false,
      });
    },
    [pathname, router, searchParams],
  );

  const handleDensityChange = useCallback(
    (nextDensity: Density) => {
      setStoredDensity(nextDensity);
      try {
        window.localStorage.setItem(DENSITY_STORAGE_KEY, nextDensity);
      } catch {
        // Ignore storage write failure
      }
      updateParams(
        { density: nextDensity === "comfortable" ? undefined : nextDensity },
        false,
      );
    },
    [updateParams],
  );

  useEffect(() => {
    if (urlQuery !== query) setQuery(urlQuery);
    // Synchronize only when the URL query changes externally.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [urlQuery]);

  useEffect(() => {
    if (query.trim() === urlQuery) return;
    const timeout = setTimeout(() => updateParams({ q: query.trim() }), 300);
    return () => clearTimeout(timeout);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query]);

  // Load tracked applications and remember job_id -> application.id for Undo/toggle
  useEffect(() => {
    if (!token) return;
    let active = true;
    api.applications
      .list(token)
      .then((applications) => {
        if (!active) return;
        const nextSet = new Set<string>();
        const nextMap = new Map<string, string>();
        applications.forEach((application) => {
          if (application.job_id) {
            nextSet.add(application.job_id);
            nextMap.set(application.job_id, application.id);
          }
        });
        trackedAppIdsRef.current = nextMap;
        setTracked(nextSet);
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
    const cachedLatest = reloadNonce === 0 ? jobsRunCache.get(latestKey) : null;
    if (cachedLatest && cachedLatest.total <= CLIENT_FILTER_MAX_TOTAL) {
      setAllJobsRun(cachedLatest);
      setJobs(cachedLatest.jobs);
      setTotal(cachedLatest.total);
      setSourceCounts(cachedLatest.source_counts ?? {});
      setLoading(false);
    } else {
      setLoading(true);
    }
    setError(null);

    api.jobs
      .list(
        token,
        { page: 1, limit: CLIENT_FILTER_MAX_TOTAL, sort: "match" },
        { signal: controller.signal },
      )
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
        setError(friendlyError(err, "Couldn't load your matches"));
      })
      .finally(() => {
        if (active && !controller.signal.aborted) setLoading(false);
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [reloadNonce, token]);

  // Auto-load when catalog was empty and a new run completes; otherwise keep user's list stable behind the update pill.
  useEffect(() => {
    if (resultsVersion === previousResultsVersionRef.current) return;
    previousResultsVersionRef.current = resultsVersion;
    if (!loading && (allJobsRun?.total ?? total) === 0) {
      jobsRunCache.delete(`${token}:latest`);
      setReloadNonce((n) => n + 1);
      acknowledgeResultsUpdate();
    }
  }, [
    acknowledgeResultsUpdate,
    allJobsRun?.total,
    loading,
    resultsVersion,
    token,
    total,
  ]);

  // Server-side fallback only when total > 200
  useEffect(() => {
    if (!token || !allJobsRun || allJobsRun.total <= CLIENT_FILTER_MAX_TOTAL) {
      return;
    }
    const controller = new AbortController();
    let active = true;
    setLoading(true);
    setError(null);
    api.jobs
      .list(
        token,
        {
          page,
          limit: PAGE_LIMIT,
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
          setSourceCounts((current) => ({
            ...current,
            ...response.source_counts,
          }));
        }
      })
      .catch((err) => {
        if (!active || controller.signal.aborted) return;
        if (err instanceof DOMException && err.name === "AbortError") return;
        setError(friendlyError(err, "Couldn't load your matches"));
      })
      .finally(() => {
        if (active && !controller.signal.aborted) setLoading(false);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [allJobsRun, page, scoreFilter, sort, source, token, urlQuery]);

  // Focus & scroll to results heading after pagination changes
  useEffect(() => {
    if (!pendingScrollFocusRef.current || loading) return;
    pendingScrollFocusRef.current = false;
    const heading = resultsHeadingRef.current;
    if (heading) {
      heading.scrollIntoView({ behavior: "auto", block: "start" });
      heading.focus({ preventScroll: true });
    }
  }, [loading, page]);

  const applyPendingUpdate = useCallback(() => {
    if (token) {
      jobsRunCache.delete(`${token}:latest`);
    }
    setReloadNonce((n) => n + 1);
    acknowledgeResultsUpdate();
  }, [acknowledgeResultsUpdate, token]);

  const fetchDetail = useCallback(
    async (jobId: string, force = false) => {
      if (!token) return;
      const cacheKey = `${token}:${jobId}`;
      if (!force && jobDetailCache.has(cacheKey)) {
        const cached = jobDetailCache.get(cacheKey)!;
        setDetails((current) =>
          current[jobId] ? current : { ...current, [jobId]: cached },
        );
        return;
      }
      setDetailLoadingId(jobId);
      setDetailErrors((current) => {
        if (!current[jobId]) return current;
        const next = { ...current };
        delete next[jobId];
        return next;
      });
      try {
        const detail = await api.jobs.get(token, jobId);
        jobDetailCache.set(cacheKey, detail);
        setDetails((current) => ({ ...current, [jobId]: detail }));
      } catch (err) {
        setDetailErrors((current) => ({
          ...current,
          [jobId]: friendlyError(err, "Couldn't load match details"),
        }));
      } finally {
        setDetailLoadingId((current) => (current === jobId ? null : current));
      }
    },
    [token],
  );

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

  const sourceOptions = useMemo(
    () => Object.entries(sourceCounts).sort(([a], [b]) => a.localeCompare(b)),
    [sourceCounts],
  );

  const catalogCount = allJobsRun?.total ?? total;
  const hiddenCount = useMemo(() => {
    const sourceList = isClientFiltered && allJobsRun ? allJobsRun.jobs : jobs;
    return sourceList.filter((item) => item.feedback?.value === "not_relevant")
      .length;
  }, [allJobsRun, isClientFiltered, jobs]);

  // Client-side filtering (0ms instant for ≤200 runs) with explicit breakdown for empty states
  const clientFilterResult = useMemo(() => {
    if (!isClientFiltered || !allJobsRun) return null;
    const minScore = scoreFromFilter(scoreFilter);
    const qLower = query.trim().toLowerCase();
    const sourceLower = source.trim().toLowerCase();

    const matchingFilters = allJobsRun.jobs.filter((job) => {
      if (minScore !== undefined && (job.final_score ?? 0) < minScore) {
        return false;
      }
      if (sourceLower && (job.site ?? "").toLowerCase() !== sourceLower) {
        return false;
      }
      if (qLower) {
        const hay =
          `${job.title ?? ""} ${job.company ?? ""} ${job.location ?? ""}`.toLowerCase();
        if (!hay.includes(qLower)) return false;
      }
      return true;
    });

    const hiddenMatching = matchingFilters.filter(
      (job) => job.feedback?.value === "not_relevant",
    );
    const visibleFiltered = showHidden
      ? hiddenMatching
      : matchingFilters.filter((job) => job.feedback?.value !== "not_relevant");

    const sorted = [...visibleFiltered].sort((a, b) => {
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

    return {
      sorted,
      filteredBeforeHideCount: matchingFilters.length,
      hiddenMatchingCount: hiddenMatching.length,
    };
  }, [
    allJobsRun,
    isClientFiltered,
    query,
    scoreFilter,
    showHidden,
    sort,
    source,
  ]);

  const effectiveTotal = clientFilterResult
    ? clientFilterResult.sorted.length
    : showHidden
      ? jobs.filter((job) => job.feedback?.value === "not_relevant").length
      : Math.max(0, total - hiddenCount);

  const totalPages = Math.max(1, Math.ceil(effectiveTotal / PAGE_LIMIT));
  const safePage = Math.min(page, totalPages);

  const visibleJobs = useMemo(() => {
    if (clientFilterResult) {
      const start = (safePage - 1) * PAGE_LIMIT;
      return clientFilterResult.sorted.slice(start, start + PAGE_LIMIT);
    }
    return showHidden
      ? jobs.filter((job) => job.feedback?.value === "not_relevant")
      : jobs.filter((job) => job.feedback?.value !== "not_relevant");
  }, [clientFilterResult, jobs, safePage, showHidden]);

  const selectedJob = useMemo(() => {
    if (visibleJobs.length === 0) return null;
    if (selectedJobId) {
      const found = visibleJobs.find((item) => item.id === selectedJobId);
      if (found) return found;
    }
    return visibleJobs[0];
  }, [selectedJobId, visibleJobs]);

  // Keep detail hydrated for the active split-view / mobile sheet role
  useEffect(() => {
    if (!selectedJob || !token) return;
    if (details[selectedJob.id]) return;
    void fetchDetail(selectedJob.id);
  }, [details, fetchDetail, selectedJob, token]);

  const untrackJob = useCallback(
    async (job: Job) => {
      if (!token) return;
      setTracked((current) => {
        const next = new Set(current);
        next.delete(job.id);
        return next;
      });
      setTrackingId(job.id);
      try {
        let appId = trackedAppIdsRef.current.get(job.id);
        if (!appId) {
          const apps = await api.applications.list(token);
          appId = apps.find((app) => app.job_id === job.id)?.id;
        }
        if (appId) {
          await api.applications.delete(token, appId);
          trackedAppIdsRef.current.delete(job.id);
        }
        toast({
          title: "Removed from Tracker",
          description: `${job.title} at ${job.company}`,
        });
      } catch (err) {
        setTracked((current) => new Set(current).add(job.id));
        const parsed = friendlyError(err, "Couldn't remove from tracker");
        toast({
          title: "Couldn't remove from Tracker",
          description: parsed.message,
          tone: "danger",
        });
      } finally {
        setTrackingId(null);
      }
    },
    [toast, token],
  );

  const toggleTrackJob = useCallback(
    async (job: Job) => {
      if (!token || trackingId === job.id) return;
      if (tracked.has(job.id)) {
        await untrackJob(job);
        return;
      }

      // Optimistic update (P2-19)
      setTracked((current) => new Set(current).add(job.id));
      setTrackingId(job.id);
      try {
        const created = await api.applications.create(token, {
          job_id: job.id,
          company: job.company,
          title: job.title,
          status: "interested",
        });
        trackedAppIdsRef.current.set(job.id, created.id);
        toast({
          title: "Saved to Tracker",
          description: `${job.title} at ${job.company}`,
          tone: "success",
          secondaryAction: { label: "View", href: "/tracker" },
          action: {
            label: "Undo",
            onClick: () => {
              void untrackJob(job);
            },
          },
        });
      } catch (err) {
        setTracked((current) => {
          const next = new Set(current);
          next.delete(job.id);
          return next;
        });
        const parsed = friendlyError(err, "Couldn't save role");
        toast({
          title: "Couldn't save to Tracker",
          description: parsed.message,
          tone: "danger",
        });
      } finally {
        setTrackingId(null);
      }
    },
    [toast, token, tracked, trackingId, untrackJob],
  );

  const exportJobs = useCallback(async () => {
    if (!token || exporting || catalogCount === 0) return;
    setExporting(true);
    setError(null);
    try {
      const { blob, filename } = await api.jobs.exportCsv(token);
      await saveDownload(blob, filename);
      toast({
        title: "CSV exported",
        description: `Downloaded all ${catalogCount} ranked roles.`,
        tone: "success",
      });
    } catch (err) {
      setError(friendlyError(err, "Couldn't export your matches"));
    } finally {
      setExporting(false);
    }
  }, [catalogCount, exporting, toast, token]);

  const updateJobFeedbackInState = useCallback(
    (jobId: string, nextFeedback: Job["feedback"]) => {
      const patch = (items: Job[]) =>
        items.map((item) =>
          item.id === jobId ? { ...item, feedback: nextFeedback } : item,
        );
      setJobs(patch);
      setAllJobsRun((current) => {
        if (!current) return current;
        const updated = { ...current, jobs: patch(current.jobs) };
        jobsRunCache.set(`${token}:latest`, updated);
        if (updated.run_id) {
          jobsRunCache.set(`${token}:${updated.run_id}`, updated);
        }
        return updated;
      });
    },
    [token],
  );

  const restoreJobFeedback = useCallback(
    async (job: Job) => {
      if (!token) return;
      setFeedbackId(job.id);
      try {
        await api.jobs.clearFeedback(token, job.id);
        updateJobFeedbackInState(job.id, null);
        toast({
          title: `Restored ${job.title}`,
          description: "This role is back in your active matches.",
          tone: "success",
        });
      } catch (err) {
        const parsed = friendlyError(err, "Couldn't restore role");
        toast({
          title: "Couldn't undo feedback",
          description: parsed.message,
          tone: "danger",
        });
      } finally {
        setFeedbackId(null);
      }
    },
    [toast, token, updateJobFeedbackInState],
  );

  const submitFeedback = useCallback(
    async (
      job: Job,
      value: JobFeedbackValue,
      reason?: JobFeedbackReason,
    ) => {
      if (!token || feedbackId === job.id) return;
      const isUntoggle = job.feedback?.value === value;
      const currentIdx = visibleJobs.findIndex((item) => item.id === job.id);
      const nextSibling =
        currentIdx >= 0
          ? visibleJobs[currentIdx + 1] ?? visibleJobs[currentIdx - 1] ?? null
          : null;

      setFeedbackId(job.id);
      setError(null);
      try {
        if (isUntoggle) {
          await api.jobs.clearFeedback(token, job.id);
        }
        const nextFeedback = isUntoggle
          ? null
          : await api.jobs.feedback(token, job.id, value, reason);

        updateJobFeedbackInState(job.id, nextFeedback);

        if (!isUntoggle && value === "not_relevant") {
          setMobileDetailOpen(false);
          setSelectedJobId(nextSibling?.id ?? null);
          window.requestAnimationFrame(() => {
            if (nextSibling) {
              cardHeadingRefs.current.get(nextSibling.id)?.focus();
            } else {
              resultsHeadingRef.current?.focus();
            }
          });
          toast({
            id: `dismiss-${job.id}`,
            title: `Hidden ${job.title}`,
            description: "Thanks — we'll use this to tune your next ranking.",
            durationMs: 8000,
            action: {
              label: "Undo",
              onClick: () => {
                void restoreJobFeedback(job);
              },
            },
          });
        } else if (isUntoggle && value === "not_relevant") {
          toast({
            title: `Restored ${job.title}`,
            description: "This role is back in your matches.",
            tone: "success",
          });
        } else if (value === "relevant") {
          toast({
            title: isUntoggle ? "Feedback cleared" : "Marked as a good match",
            description: isUntoggle
              ? undefined
              : "Thanks — we'll use this to tune your next ranking.",
            tone: isUntoggle ? "default" : "success",
          });
        }
      } catch (err) {
        const parsed = friendlyError(err, "Couldn't save match feedback");
        toast({
          title: "Couldn't save feedback",
          description: parsed.message,
          tone: "danger",
        });
      } finally {
        setFeedbackId(null);
      }
    },
    [
      feedbackId,
      restoreJobFeedback,
      toast,
      token,
      updateJobFeedbackInState,
      visibleJobs,
    ],
  );

  const handleSelectJob = useCallback((job: Job) => {
    setSelectedJobId(job.id);
    if (
      typeof window !== "undefined" &&
      !window.matchMedia("(min-width: 1024px)").matches
    ) {
      setMobileDetailOpen(true);
    }
  }, []);

  const clearAllFilters = useCallback(() => {
    setQuery("");
    setShowHidden(false);
    const next = new URLSearchParams(searchParams.toString());
    next.delete("q");
    next.delete("min_score");
    next.delete("source");
    next.delete("page");
    const nextQuery = next.toString();
    router.replace(nextQuery ? `${pathname}?${nextQuery}` : pathname, {
      scroll: false,
    });
  }, [pathname, router, searchParams]);

  const goToPage = useCallback(
    (targetPage: number) => {
      pendingScrollFocusRef.current = true;
      updateParams(
        { page: targetPage <= 1 ? undefined : targetPage },
        false,
      );
    },
    [updateParams],
  );

  // Triage keyboard shortcuts (P2-10)
  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (isEditableElement(event.target)) return;

      const targetEl = event.target instanceof Element ? event.target : null;
      const inModal = Boolean(
        targetEl?.closest('[role="dialog"],[role="alertdialog"]') ||
          document.querySelector(
            '[role="dialog"],[role="alertdialog"],[aria-modal="true"]',
          ),
      );

      if (event.key === "?") {
        if (!shortcutsOpen && inModal) return;
        event.preventDefault();
        setShortcutsOpen((open) => !open);
        return;
      }

      if (shortcutsOpen || mobileDetailOpen || inModal) return;

      if (event.key === "/") {
        event.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
        return;
      }

      if (visibleJobs.length === 0) return;
      const activeIdx = selectedJob
        ? visibleJobs.findIndex((item) => item.id === selectedJob.id)
        : 0;

      if (event.key === "j") {
        event.preventDefault();
        const nextIdx = Math.min(visibleJobs.length - 1, Math.max(0, activeIdx) + 1);
        const target = visibleJobs[nextIdx];
        if (target) {
          setSelectedJobId(target.id);
          const btn = cardHeadingRefs.current.get(target.id);
          btn?.focus();
          btn?.scrollIntoView({ block: "nearest" });
        }
        return;
      }

      if (event.key === "k") {
        event.preventDefault();
        const prevIdx = Math.max(0, (activeIdx < 0 ? 0 : activeIdx) - 1);
        const target = visibleJobs[prevIdx];
        if (target) {
          setSelectedJobId(target.id);
          const btn = cardHeadingRefs.current.get(target.id);
          btn?.focus();
          btn?.scrollIntoView({ block: "nearest" });
        }
        return;
      }

      if (!selectedJob) return;

      if (event.key === "o") {
        event.preventDefault();
        const safeUrl = getSafeExternalUrl(selectedJob.job_url);
        if (safeUrl) {
          void openExternalUrl(safeUrl);
        }
        return;
      }

      if (event.key === "t") {
        event.preventDefault();
        void toggleTrackJob(selectedJob);
        return;
      }

      if (event.key === "x") {
        event.preventDefault();
        void submitFeedback(selectedJob, "not_relevant");
      }
    }

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    mobileDetailOpen,
    selectedJob,
    shortcutsOpen,
    submitFeedback,
    toggleTrackJob,
    visibleJobs,
  ]);

  const hasActiveFilters = Boolean(
    query.trim() || scoreFilter !== "all" || source,
  );
  const filteredBeforeHideCount = clientFilterResult
    ? clientFilterResult.filteredBeforeHideCount
    : jobs.length;
  const hiddenMatchingCount = clientFilterResult
    ? clientFilterResult.hiddenMatchingCount
    : jobs.filter((job) => job.feedback?.value === "not_relevant").length;

  const freshnessTimestamp =
    allJobsRun?.completed_at ?? latestRun?.finished_at ?? null;
  const freshness = formatRelativeTime(freshnessTimestamp);

  const rangeStart =
    effectiveTotal === 0 ? 0 : (safePage - 1) * PAGE_LIMIT + 1;
  const rangeEnd = Math.min(effectiveTotal, safePage * PAGE_LIMIT);

  const statusAnnouncement = loading
    ? "Loading matches"
    : `${effectiveTotal} ${effectiveTotal === 1 ? "match" : "matches"}${
        showHidden ? " hidden by feedback" : ""
      }`;

  const showPreliminaryBanner =
    isRunActive &&
    (phase === "phase1_ready" || phase === "phase2_enriching");

  return (
    <AppShell>
      {/* Compact wayfinding header (P1-1, P1-14) */}
      <header className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold tracking-[-0.02em] text-foreground">
            Matches
          </h1>
          <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
            {freshness ? (
              <>
                <span>
                  Ranked{" "}
                  <time
                    dateTime={freshnessTimestamp ?? undefined}
                    title={freshness.absolute}
                    className="font-medium text-foreground"
                  >
                    {freshness.relative}
                  </time>
                </span>
                <span aria-hidden="true">·</span>
              </>
            ) : null}
            <span>
              <span className="font-medium tabular-nums text-foreground">
                {effectiveTotal}
              </span>{" "}
              {showHidden
                ? effectiveTotal === 1
                  ? "hidden role"
                  : "hidden roles"
                : effectiveTotal === 1
                  ? "role"
                  : "roles"}
              {sourceOptions.length > 1
                ? ` from ${sourceOptions.length} sources`
                : ""}
            </span>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label="Result density"
            className="flex items-center gap-1 rounded-xl border border-border/70 bg-muted/60 p-1"
          >
            {(
              [
                ["comfortable", "Comfortable"],
                ["compact", "Compact"],
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                aria-pressed={density === value}
                onClick={() => handleDensityChange(value)}
                className={cn(
                  "min-h-8 rounded-lg px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
                  density === value
                    ? "bg-card text-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {label}
              </button>
            ))}
          </div>

          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-9 rounded-xl"
            onClick={() => void exportJobs()}
            disabled={!token || catalogCount === 0 || exporting}
            aria-label={
              catalogCount > 0
                ? `Export all ${catalogCount} ranked matches as CSV`
                : "Export matches as CSV"
            }
          >
            <Download className="size-3.5" aria-hidden="true" />
            {exporting
              ? "Exporting…"
              : catalogCount > 0
                ? `Export all (${catalogCount})`
                : "Export CSV"}
          </Button>

          <Button
            type="button"
            variant="outline"
            size="icon-sm"
            className="size-9 rounded-xl"
            title="Keyboard shortcuts (?)"
            aria-label="Keyboard shortcuts"
            onClick={() => setShortcutsOpen(true)}
          >
            <Keyboard className="size-4" aria-hidden="true" />
          </Button>
        </div>
      </header>

      {/* Live RunState status & non-disruptive re-rank update pill (P1-7) */}
      {(isRunActive || pendingResultsUpdate) && (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-2.5 rounded-2xl border border-primary/20 bg-primary/5 px-4 py-2.5 text-xs">
          <div className="flex min-w-0 items-center gap-2 text-foreground">
            {isRunActive ? (
              <>
                <RefreshCw
                  className="size-3.5 shrink-0 animate-spin text-primary"
                  aria-hidden="true"
                />
                <span className="font-medium">
                  {showPreliminaryBanner
                    ? "Preliminary ranking · refining with AI…"
                    : stageLabel(activeRun?.stage, phase, activeRun?.status)}
                </span>
                {elapsedSeconds > 0 && (
                  <span className="tabular-nums text-muted-foreground">
                    · {formatElapsed(elapsedSeconds)}
                  </span>
                )}
              </>
            ) : (
              <>
                <Sparkles
                  className="size-3.5 shrink-0 text-primary"
                  aria-hidden="true"
                />
                <span className="font-medium">
                  {pendingResultsCount != null
                    ? `${pendingResultsCount} new / re-ranked roles available`
                    : "New / re-ranked roles available"}
                </span>
              </>
            )}
          </div>

          {pendingResultsUpdate && (
            <Button
              type="button"
              size="sm"
              className="h-8 rounded-full px-3 text-xs"
              onClick={applyPendingUpdate}
            >
              Show updated matches
            </Button>
          )}
        </div>
      )}

      {/* Sticky filter toolbar + removable active-filter chips (P0-3, P1-12, P1-13) */}
      <section
        aria-label="Filter and sort matches"
        className="surface-panel sticky top-16 z-20 mt-4 p-3 lg:top-0"
      >
        <div className="flex flex-col gap-2.5 lg:flex-row lg:items-center">
          <label className="relative min-w-0 flex-1">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
            <span className="sr-only">Search all matches</span>
            <Input
              ref={searchInputRef}
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search roles, companies, or locations (/)"
              className="h-9 rounded-xl border-border/70 bg-muted/50 pl-9 shadow-none focus-visible:bg-card"
            />
          </label>

          <div className="flex flex-wrap items-center gap-2">
            <div
              role="group"
              aria-label="Match quality filter"
              className="flex items-center gap-1 rounded-xl border border-border/70 bg-muted/60 p-1"
            >
              {(
                [
                  ["all", "All"],
                  ["excellent", `${SCORE_BANDS.EXCELLENT_MIN}%+`],
                  ["strong", `${SCORE_BANDS.STRONG_MIN}%+`],
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  onClick={() =>
                    updateParams({ min_score: scoreFromFilter(value) })
                  }
                  aria-pressed={scoreFilter === value}
                  className={cn(
                    "min-h-8 rounded-lg px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
                    scoreFilter === value
                      ? "bg-card text-foreground shadow-sm"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {label}
                </button>
              ))}
            </div>

            {sourceOptions.length > 1 && (
              <label className="flex h-9 items-center gap-1.5 rounded-xl border border-border bg-card px-2.5 text-xs font-medium text-muted-foreground focus-within:ring-2 focus-within:ring-ring focus-within:ring-offset-2 focus-within:ring-offset-background">
                <span className="sr-only">Source</span>
                <select
                  value={source}
                  onChange={(event) =>
                    updateParams({ source: event.target.value })
                  }
                  className="h-full max-w-36 bg-transparent py-0 leading-none text-foreground outline-transparent"
                >
                  <option value="">All sources</option>
                  {sourceOptions.map(([name, count]) => (
                    <option key={name} value={name}>
                      {name} ({count})
                    </option>
                  ))}
                </select>
              </label>
            )}

            <label className="flex h-9 items-center gap-1.5 rounded-xl border border-border bg-card px-2.5 text-xs font-medium text-muted-foreground focus-within:ring-2 focus-within:ring-ring focus-within:ring-offset-2 focus-within:ring-offset-background">
              <SlidersHorizontal
                className="size-3.5 shrink-0"
                aria-hidden="true"
              />
              <span className="sr-only sm:not-sr-only">Sort</span>
              <select
                value={sort}
                onChange={(event) =>
                  updateParams({
                    sort:
                      event.target.value === "match"
                        ? undefined
                        : event.target.value,
                  })
                }
                className="h-full bg-transparent py-0 leading-none text-foreground outline-transparent"
              >
                <option value="match">Best match</option>
                <option value="newest">Newest</option>
                <option value="company">Company</option>
              </select>
            </label>

            {(hiddenCount > 0 || showHidden) && (
              <Button
                type="button"
                variant={showHidden ? "secondary" : "outline"}
                size="sm"
                aria-pressed={showHidden}
                onClick={() => setShowHidden((current) => !current)}
                className="h-9 rounded-xl text-xs"
              >
                <EyeOff className="size-3.5" aria-hidden="true" />
                Hidden ({hiddenCount})
              </Button>
            )}
          </div>
        </div>

        {(hasActiveFilters || showHidden) && (
          <div className="mt-2.5 flex flex-wrap items-center gap-1.5 border-t border-border/60 pt-2.5">
            <span className="text-xs text-muted-foreground">Active:</span>
            {scoreFilter !== "all" && (
              <span className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/60 py-0.5 pl-2.5 pr-1 text-xs font-medium text-foreground">
                {scoreFilter === "excellent"
                  ? `${SCORE_BANDS.EXCELLENT_MIN}%+`
                  : `${SCORE_BANDS.STRONG_MIN}%+`}
                <button
                  type="button"
                  aria-label="Remove score filter"
                  onClick={() => updateParams({ min_score: undefined })}
                  className="inline-flex size-6 items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <X className="size-3" aria-hidden="true" />
                </button>
              </span>
            )}
            {source && (
              <span className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/60 py-0.5 pl-2.5 pr-1 text-xs font-medium text-foreground">
                Source: {source}
                <button
                  type="button"
                  aria-label={`Remove ${source} source filter`}
                  onClick={() => updateParams({ source: undefined })}
                  className="inline-flex size-6 items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <X className="size-3" aria-hidden="true" />
                </button>
              </span>
            )}
            {query.trim() && (
              <span className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/60 py-0.5 pl-2.5 pr-1 text-xs font-medium text-foreground">
                &lsquo;{query.trim()}&rsquo;
                <button
                  type="button"
                  aria-label="Clear search filter"
                  onClick={() => {
                    setQuery("");
                    updateParams({ q: undefined });
                  }}
                  className="inline-flex size-6 items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <X className="size-3" aria-hidden="true" />
                </button>
              </span>
            )}
            {showHidden && (
              <span className="inline-flex items-center gap-1 rounded-full border border-warning-border bg-warning-bg py-0.5 pl-2.5 pr-1 text-xs font-medium text-warning-fg">
                Hidden roles
                <button
                  type="button"
                  aria-label="Return to active matches"
                  onClick={() => setShowHidden(false)}
                  className="inline-flex size-6 items-center justify-center rounded-full hover:bg-background/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <X className="size-3" aria-hidden="true" />
                </button>
              </span>
            )}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={clearAllFilters}
              className="h-8 rounded-full px-3 text-xs text-muted-foreground hover:text-foreground"
            >
              Clear all
            </Button>
          </div>
        )}
      </section>

      {error && (
        <ErrorBanner
          message={error.message}
          detail={error.detail}
          onRetry={() => setReloadNonce((n) => n + 1)}
          className="mt-4"
        />
      )}

      {/* Visually hidden live count status (P1-19) */}
      <p role="status" aria-live="polite" className="sr-only">
        {statusAnnouncement}
      </p>

      {/* Explainable Split-View (lg+ desktop) + List & Mobile Sheet (<lg) */}
      <div className="mt-5 grid gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(22rem,28rem)] xl:grid-cols-[minmax(0,1fr)_minmax(25rem,31rem)] lg:items-start">
        <section
          aria-labelledby="matches-results-heading"
          aria-busy={loading}
          className="min-w-0"
        >
          <h2
            id="matches-results-heading"
            ref={resultsHeadingRef}
            tabIndex={-1}
            className="sr-only focus:not-sr-only focus:mb-3 focus:inline-block focus:rounded-lg focus:px-2 focus:py-1 focus:text-sm focus:font-semibold focus:ring-2 focus:ring-ring"
          >
            Results
          </h2>

          <div className={density === "compact" ? "space-y-2" : "space-y-3"}>
            {loading &&
              Array.from({ length: 5 }).map((_, index) => (
                <div
                  key={index}
                  className={cn(
                    "animate-pulse border border-border/70 bg-card/60",
                    density === "compact"
                      ? "h-14 rounded-xl"
                      : "h-40 rounded-2xl",
                  )}
                />
              ))}

            {!loading &&
              visibleJobs.map((job) => (
                <div
                  key={job.id}
                  onMouseEnter={() => prefetchDetail(job.id)}
                  onFocus={() => prefetchDetail(job.id)}
                >
                  <JobCard
                    job={job}
                    dense={density === "compact"}
                    selected={selectedJob?.id === job.id}
                    onSelect={handleSelectJob}
                    titleButtonRef={(el) => {
                      if (el) cardHeadingRefs.current.set(job.id, el);
                      else cardHeadingRefs.current.delete(job.id);
                    }}
                    tracked={tracked.has(job.id)}
                    tracking={trackingId === job.id}
                    onTrack={toggleTrackJob}
                    token={token}
                    feedback={job.feedback?.value}
                    feedbacking={feedbackId === job.id}
                    onFeedback={submitFeedback}
                  />
                </div>
              ))}

            {/* Explicit empty states (P1-11) */}
            {!loading && visibleJobs.length === 0 && (
              <div className="surface-panel px-6 py-12 text-center">
                <span className="mx-auto grid size-12 place-items-center rounded-2xl bg-secondary text-primary">
                  <Search className="size-5" aria-hidden="true" />
                </span>

                {catalogCount === 0 ? (
                  <>
                    <h3 className="mt-4 text-base font-semibold text-foreground">
                      No ranked roles yet
                    </h3>
                    <p className="mx-auto mt-1 max-w-md text-sm text-muted-foreground">
                      Run a search to discover and rank open roles matched to
                      your resume and preferences.
                    </p>
                    <Button
                      type="button"
                      className="mt-5 rounded-xl"
                      disabled={triggering || isRunActive || !token}
                      onClick={() => void triggerRun()}
                    >
                      <RefreshCw
                        className={cn(
                          "size-4",
                          (triggering || isRunActive) && "animate-spin",
                        )}
                        aria-hidden="true"
                      />
                      {triggering || isRunActive
                        ? "Refreshing matches…"
                        : "Refresh matches"}
                    </Button>
                  </>
                ) : !showHidden &&
                  hiddenMatchingCount > 0 &&
                  filteredBeforeHideCount > 0 ? (
                  <>
                    <h3 className="mt-4 text-base font-semibold text-foreground">
                      All matching roles are hidden by your feedback
                    </h3>
                    <p className="mx-auto mt-1 max-w-md text-sm text-muted-foreground">
                      You previously marked{" "}
                      {hiddenMatchingCount === 1
                        ? "this role"
                        : `all ${hiddenMatchingCount} matching roles`}{" "}
                      as not a fit. Review hidden roles to restore any of them.
                    </p>
                    <div className="mt-5 flex flex-wrap justify-center gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        className="rounded-xl"
                        onClick={() => setShowHidden(true)}
                      >
                        <EyeOff className="size-4" aria-hidden="true" />
                        Show hidden ({hiddenCount})
                      </Button>
                      {hasActiveFilters && (
                        <Button
                          type="button"
                          variant="ghost"
                          className="rounded-xl"
                          onClick={clearAllFilters}
                        >
                          Clear filters
                        </Button>
                      )}
                    </div>
                  </>
                ) : hasActiveFilters ? (
                  <>
                    <h3 className="mt-4 text-base font-semibold text-foreground">
                      No roles match your current filters
                    </h3>
                    <p className="mx-auto mt-1 max-w-md text-sm text-muted-foreground">
                      Try broadening your search
                      {query.trim() ? ` for "${query.trim()}"` : ""} or resetting
                      the active filters.
                    </p>
                    <Button
                      type="button"
                      variant="outline"
                      className="mt-5 rounded-xl"
                      onClick={clearAllFilters}
                    >
                      Clear filters
                    </Button>
                  </>
                ) : (
                  <>
                    <h3 className="mt-4 text-base font-semibold text-foreground">
                      No hidden roles
                    </h3>
                    <p className="mx-auto mt-1 max-w-md text-sm text-muted-foreground">
                      Roles you mark as not a fit will appear here so you can
                      restore them anytime.
                    </p>
                    <Button
                      type="button"
                      variant="outline"
                      className="mt-5 rounded-xl"
                      onClick={() => setShowHidden(false)}
                    >
                      Back to active matches
                    </Button>
                  </>
                )}
              </div>
            )}
          </div>

          {/* Pagination: hidden when loading or total <= limit (P1-12, P2-6) */}
          {!loading && effectiveTotal > PAGE_LIMIT && (
            <footer className="mt-6 flex flex-wrap items-center justify-between gap-3 border-t border-border/70 pt-4">
              <p className="text-sm text-muted-foreground">
                Showing{" "}
                <span className="font-medium tabular-nums text-foreground">
                  {rangeStart}–{rangeEnd}
                </span>{" "}
                of{" "}
                <span className="font-medium tabular-nums text-foreground">
                  {effectiveTotal}
                </span>{" "}
                <span className="hidden sm:inline">
                  · Page {safePage} of {totalPages}
                </span>
              </p>
              <div className="flex gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-9 rounded-xl"
                  onClick={() => goToPage(Math.max(1, safePage - 1))}
                  disabled={safePage <= 1 || loading}
                >
                  Previous
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-9 rounded-xl"
                  onClick={() => goToPage(Math.min(totalPages, safePage + 1))}
                  disabled={safePage >= totalPages || loading}
                >
                  Next
                </Button>
              </div>
            </footer>
          )}
        </section>

        {/* Desktop persistent Explainable Detail Panel (Structural Upgrade 3) */}
        <aside
          aria-label="Selected match explanation"
          className="hidden lg:sticky lg:top-24 lg:block"
        >
          <h2 className="sr-only">Match explanation</h2>
          {loading ? (
            <div className="surface-panel h-96 animate-pulse p-5" />
          ) : selectedJob ? (
            <div
              tabIndex={0}
              className="surface-panel max-h-[calc(100vh-7.5rem)] overflow-y-auto p-5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
            >
              <JobDetailPanel
                job={selectedJob}
                detail={details[selectedJob.id]}
                detailLoading={detailLoadingId === selectedJob.id}
                detailError={detailErrors[selectedJob.id] ?? null}
                onRetryDetail={() => void fetchDetail(selectedJob.id, true)}
                tracked={tracked.has(selectedJob.id)}
                tracking={trackingId === selectedJob.id}
                onTrack={toggleTrackJob}
                token={token}
                feedback={selectedJob.feedback?.value}
                feedbacking={feedbackId === selectedJob.id}
                onFeedback={submitFeedback}
              />
            </div>
          ) : (
            <div className="surface-panel p-6 text-center">
              <Sparkles
                className="mx-auto size-5 text-muted-foreground"
                aria-hidden="true"
              />
              <p className="mt-2 text-sm font-medium text-foreground">
                Select a role to inspect why it fits
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                Score breakdowns, skill matches, possible gaps, and your
                application kit appear here.
              </p>
            </div>
          )}
        </aside>
      </div>

      {/* Mobile Explainable Detail Sheet (<lg) */}
      <Dialog
        open={mobileDetailOpen && Boolean(selectedJob)}
        onOpenChange={setMobileDetailOpen}
      >
        <DialogContent variant="sheet" closeLabel="Close match details">
          {selectedJob && (
            <>
              <DialogHeader>
                <DialogTitle>{selectedJob.title}</DialogTitle>
                <DialogDescription>
                  {selectedJob.company}
                  {selectedJob.location ? ` · ${selectedJob.location}` : ""}
                  {selectedJob.site ? ` · via ${selectedJob.site}` : ""}
                </DialogDescription>
              </DialogHeader>
              <JobDetailPanel
                job={selectedJob}
                detail={details[selectedJob.id]}
                detailLoading={detailLoadingId === selectedJob.id}
                detailError={detailErrors[selectedJob.id] ?? null}
                onRetryDetail={() => void fetchDetail(selectedJob.id, true)}
                tracked={tracked.has(selectedJob.id)}
                tracking={trackingId === selectedJob.id}
                onTrack={toggleTrackJob}
                token={token}
                feedback={selectedJob.feedback?.value}
                feedbacking={feedbackId === selectedJob.id}
                onFeedback={submitFeedback}
                inDialog
                className="mt-4"
              />
            </>
          )}
        </DialogContent>
      </Dialog>

      {/* Keyboard Shortcuts Help Dialog (P2-10) */}
      <Dialog open={shortcutsOpen} onOpenChange={setShortcutsOpen}>
        <DialogContent
          variant="modal"
          closeLabel="Close keyboard shortcuts"
          className="max-w-md"
        >
          <DialogHeader>
            <DialogTitle>Keyboard shortcuts</DialogTitle>
            <DialogDescription>
              Triage matches quickly from the keyboard. Shortcuts pause while
              typing in an input.
            </DialogDescription>
          </DialogHeader>
          <dl className="mt-4 divide-y divide-border/70 text-sm">
            {KEYBOARD_SHORTCUTS.map((shortcut) => (
              <div
                key={shortcut.key}
                className="flex items-center justify-between gap-4 py-2.5"
              >
                <dt className="text-foreground">{shortcut.description}</dt>
                <dd>
                  <kbd className="inline-flex min-w-7 items-center justify-center rounded-lg border border-border bg-muted px-2 py-0.5 font-mono text-xs font-semibold text-foreground">
                    {shortcut.key}
                  </kbd>
                </dd>
              </div>
            ))}
          </dl>
        </DialogContent>
      </Dialog>
    </AppShell>
  );
}

export default function JobsPage() {
  return (
    <Suspense
      fallback={
        <AppShell>
          <MatchesSkeleton />
        </AppShell>
      }
    >
      <JobsPageContent />
    </Suspense>
  );
}
