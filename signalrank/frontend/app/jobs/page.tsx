"use client";

import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useSession } from "next-auth/react";
import {
  ArrowRight,
  Building2,
  Clock3,
  Cpu,
  Download,
  EyeOff,
  Filter,
  Globe,
  Keyboard,
  MapPin,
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
  getEffectiveLowMemoryMode,
  getSafeExternalUrl,
  openExternalUrl,
  saveDownload,
  subscribeLowMemoryMode,
  syncLowMemoryModeCache,
} from "@/lib/desktop";
import {
  formatElapsed,
  formatRelativeTime,
  friendlyError,
  normalizeCompanyTier,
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
  JobsDateRange,
  JobsResponse,
  JobsScope,
  JobsSort,
} from "@/types";

type ScoreFilter = "all" | "excellent" | "strong";
type SortOption = JobsSort;
type Density = "comfortable" | "compact";

const jobsPageCache = new Map<string, JobsResponse>();
const jobDetailCache = new Map<string, JobDetail>();
const DENSITY_STORAGE_KEY = "signalrank:matches-density";
const PAGE_LIMIT = 50;
const LOW_MEMORY_PAGE_LIMIT = 20;
const LOW_MEMORY_DETAIL_CACHE_MAX = 10;
const DEFAULT_DETAIL_CACHE_MAX = 100;
const LOW_MEMORY_PAGE_CACHE_MAX = 2;
const DEFAULT_PAGE_CACHE_MAX = 10;
const SEARCH_DEBOUNCE_MS = 250;
const DEFAULT_LOCATION_CHIPS = ["Remote", "India", "Bengaluru"] as const;

function setBoundedMapEntry<K, V>(
  cache: Map<K, V>,
  key: K,
  value: V,
  maxSize: number,
): void {
  if (cache.has(key)) {
    cache.delete(key);
  }
  cache.set(key, value);
  while (cache.size > maxSize) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
  }
}

function pruneRecordLru<V>(
  record: Record<string, V>,
  keyToAdd: string,
  valueToAdd: V,
  maxSize: number,
): Record<string, V> {
  const next: Record<string, V> = {};
  const entries = Object.entries(record).filter(([key]) => key !== keyToAdd);
  const keepCount = Math.max(0, maxSize - 1);
  for (const [key, val] of entries.slice(-keepCount)) {
    next[key] = val;
  }
  next[keyToAdd] = valueToAdd;
  return next;
}

const TIER_FILTER_OPTIONS = [
  { value: "", label: "All", keys: [] as readonly string[] },
  {
    value: "tier_s,tier_a",
    label: "Top Companies (S & A)",
    keys: ["tier_s", "tier_a"] as readonly string[],
  },
  { value: "tier_s", label: "Tier S", keys: ["tier_s"] as readonly string[] },
  { value: "tier_a", label: "Tier A", keys: ["tier_a"] as readonly string[] },
  { value: "tier_b", label: "Tier B", keys: ["tier_b"] as readonly string[] },
  { value: "tier_c", label: "Tier C", keys: ["tier_c"] as readonly string[] },
] as const;

const DATE_RANGE_OPTIONS: ReadonlyArray<{
  value: JobsDateRange;
  label: string;
}> = [
  { value: "any", label: "Any time" },
  { value: "24h", label: "24h" },
  { value: "7d", label: "7d" },
  { value: "15d", label: "15d" },
  { value: "30d", label: "30d" },
];

const KNOWN_SOURCE_LABELS: Record<string, string> = {
  greenhouse: "Greenhouse",
  ashby: "Ashby",
  lever: "Lever",
  smartrecruiters: "SmartRecruiters",
  amazon: "Amazon",
  indeed: "Indeed",
  remotive: "Remotive",
  himalayas: "Himalayas",
  jobicy: "Jobicy",
  linkedin: "LinkedIn",
  workday: "Workday",
  glassdoor: "Glassdoor",
};

function formatSourceLabel(source: string): string {
  const key = source.trim().toLowerCase();
  if (KNOWN_SOURCE_LABELS[key]) return KNOWN_SOURCE_LABELS[key];
  return source
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function parseScope(value: string | null): JobsScope {
  return value === "catalog" ? "catalog" : "matches";
}

function parseDateRange(value: string | null): JobsDateRange {
  if (
    value === "24h" ||
    value === "7d" ||
    value === "15d" ||
    value === "30d"
  ) {
    return value;
  }
  return "any";
}

function parseSort(value: string | null, scope: JobsScope): SortOption {
  if (
    value === "match" ||
    value === "top_companies" ||
    value === "newest" ||
    value === "company"
  ) {
    return value;
  }
  return scope === "catalog" ? "top_companies" : "match";
}

function normalizeTierKey(tier: string | null | undefined): string {
  const normalized = normalizeCompanyTier(tier);
  if (normalized) return `tier_${normalized.toLowerCase()}`;
  const cleaned = (tier ?? "").trim().toLowerCase();
  if (cleaned === "d" || cleaned === "tier_d") return "tier_d";
  return "default";
}

function computeTierCounts(items: Job[]): Record<string, number> {
  const counts: Record<string, number> = {};
  items.forEach((item) => {
    const key = normalizeTierKey(item.company_tier);
    counts[key] = (counts[key] ?? 0) + 1;
  });
  return counts;
}

function computeSourceCounts(items: Job[]): Record<string, number> {
  const counts: Record<string, number> = {};
  items.forEach((item) => {
    if (!item.site) return;
    counts[item.site] = (counts[item.site] ?? 0) + 1;
  });
  return counts;
}

function tierFilterLabel(tiersParam: string): string {
  const preset = TIER_FILTER_OPTIONS.find((opt) => opt.value === tiersParam);
  if (preset) return preset.label;
  return tiersParam
    .split(",")
    .map((part) => {
      const normalized = normalizeCompanyTier(part);
      return normalized ? `Tier ${normalized}` : part.trim();
    })
    .filter(Boolean)
    .join(", ");
}

function dateRangeLabel(range: JobsDateRange): string {
  const found = DATE_RANGE_OPTIONS.find((opt) => opt.value === range);
  return found ? found.label : range;
}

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

  const rawScopeParam = searchParams.get("scope");
  const isScopeExplicit =
    rawScopeParam === "matches" || rawScopeParam === "catalog";
  const scope = parseScope(rawScopeParam);
  const page = Math.max(1, Number(searchParams.get("page")) || 1);
  const urlQuery = searchParams.get("q") ?? "";
  const scoreFilter: ScoreFilter =
    scope === "matches" ? filterFromScore(searchParams.get("min_score")) : "all";
  const sortParam = searchParams.get("sort");
  const sort = parseSort(sortParam, scope);
  const tiers = (searchParams.get("tiers") ?? "").trim();
  const dateRange = parseDateRange(searchParams.get("date_range"));
  const source = searchParams.get("source") ?? "";
  const locationFilter = (searchParams.get("location") ?? "").trim();
  const urlDensityParam = searchParams.get("density");

  const lowMemoryMode = useSyncExternalStore(
    subscribeLowMemoryMode,
    getEffectiveLowMemoryMode,
    () => false,
  );
  const effectivePageLimit = lowMemoryMode ? LOW_MEMORY_PAGE_LIMIT : PAGE_LIMIT;
  const detailCacheMax = lowMemoryMode
    ? LOW_MEMORY_DETAIL_CACHE_MAX
    : DEFAULT_DETAIL_CACHE_MAX;
  const pageCacheMax = lowMemoryMode
    ? LOW_MEMORY_PAGE_CACHE_MAX
    : DEFAULT_PAGE_CACHE_MAX;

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
  const [lastCompletedAt, setLastCompletedAt] = useState<string | null>(null);
  const [total, setTotal] = useState(0);
  const [matchesTotal, setMatchesTotal] = useState<number | null>(null);
  const [catalogTotal, setCatalogTotal] = useState<number | null>(null);
  const [catalogFilteredTotal, setCatalogFilteredTotal] = useState<
    number | null
  >(null);
  const [query, setQuery] = useState(urlQuery);
  const [locationInput, setLocationInput] = useState(locationFilter);
  const [preferredLocations, setPreferredLocations] = useState<string[]>([]);
  const [sourceCounts, setSourceCounts] = useState<Record<string, number>>({});
  const [tierCounts, setTierCounts] = useState<Record<string, number>>({});
  const [facetsScope, setFacetsScope] = useState<JobsScope>(scope);
  const facetsScopeRef = useRef<JobsScope>(scope);
  const [coldStartBanner, setColdStartBanner] = useState(false);
  const autoFallbackDoneRef = useRef(false);
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);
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

  const updateParams = useCallback(
    (
      updates: Record<string, string | number | undefined>,
      resetPage = true,
      historyMode: "replace" | "push" = "replace",
    ) => {
      const next = new URLSearchParams(searchParams.toString());
      Object.entries(updates).forEach(([key, value]) => {
        if (value === undefined || value === "") next.delete(key);
        else next.set(key, String(value));
      });
      if (resetPage && !("page" in updates)) next.delete("page");
      const nextQuery = next.toString();
      const targetUrl = nextQuery ? `${pathname}?${nextQuery}` : pathname;
      if (historyMode === "push") {
        router.push(targetUrl, { scroll: false });
      } else {
        router.replace(targetUrl, { scroll: false });
      }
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
    const timeout = setTimeout(
      () => updateParams({ q: query.trim() || undefined }, true, "replace"),
      SEARCH_DEBOUNCE_MS,
    );
    return () => clearTimeout(timeout);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query]);

  useEffect(() => {
    if (locationFilter !== locationInput) setLocationInput(locationFilter);
    // Synchronize only when the URL location param changes externally.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locationFilter]);

  useEffect(() => {
    if (locationInput.trim() === locationFilter) return;
    const timeout = setTimeout(
      () =>
        updateParams(
          { location: locationInput.trim() || undefined },
          true,
          "replace",
        ),
      SEARCH_DEBOUNCE_MS,
    );
    return () => clearTimeout(timeout);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locationInput]);

  // Load user's preferred locations and sync effective Low Memory Mode from backend profile
  useEffect(() => {
    if (!token) return;
    let active = true;
    api.profile
      .get(token)
      .then((res) => {
        if (!active) return;
        const effectiveLowMemory =
          res.effective_low_memory_mode ??
          res.profile?.effective_low_memory_mode;
        if (typeof effectiveLowMemory === "boolean") {
          syncLowMemoryModeCache(effectiveLowMemory);
        }
        const locs =
          res.profile?.preferred_locations ??
          res.profile?.config_overrides?.location_scoring
            ?.preferred_locations ??
          res.profile?.config_overrides?.scraping?.locations ??
          [];
        setPreferredLocations(
          locs.map((loc) => loc.trim()).filter(Boolean).slice(0, 3),
        );
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [token]);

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

  // Single unified server-side fetch (limit=50): eliminates >200 double-fetch,
  // enables full-description FTS5 search, returns live catalog_filtered_total,
  // and handles UX2 cold-start auto-fallback to All Jobs Catalog.
  useEffect(() => {
    if (!token) return;
    const controller = new AbortController();
    let active = true;
    const isUnfilteredPage1 =
      page === 1 &&
      !urlQuery.trim() &&
      scoreFilter === "all" &&
      !source &&
      !locationFilter &&
      !tiers &&
      dateRange === "any";
    const cacheKey = `${token}:${scope}:${sort}:${effectivePageLimit}:default`;
    const cached =
      reloadNonce === 0 && isUnfilteredPage1
        ? jobsPageCache.get(cacheKey)
        : null;

    if (cached) {
      setJobs(cached.jobs);
      setTotal(cached.total);
      setLastCompletedAt(cached.completed_at ?? null);
      if (cached.matches_total != null) {
        setMatchesTotal(cached.matches_total);
      } else if (scope === "matches") {
        setMatchesTotal(cached.total);
      }
      if (cached.catalog_total != null) {
        setCatalogTotal(cached.catalog_total);
      } else if (scope === "catalog") {
        setCatalogTotal(cached.total);
      }
      setCatalogFilteredTotal(cached.catalog_filtered_total ?? null);
      setSourceCounts(cached.source_counts ?? computeSourceCounts(cached.jobs));
      setTierCounts(cached.tier_counts ?? computeTierCounts(cached.jobs));
      facetsScopeRef.current = scope;
      setFacetsScope(scope);
      setLoading(false);
    } else {
      setLoading(true);
    }
    setError(null);

    api.jobs
      .list(
        token,
        {
          scope,
          page,
          limit: effectivePageLimit,
          q: urlQuery.trim() || undefined,
          min_score:
            scope === "matches" ? scoreFromFilter(scoreFilter) : undefined,
          source: source || undefined,
          location: locationFilter || undefined,
          tiers: tiers || undefined,
          date_range: dateRange !== "any" ? dateRange : undefined,
          sort,
        },
        { signal: controller.signal },
      )
      .then((response) => {
        if (!active) return;

        const nextMatchesTotal =
          response.matches_total ??
          (scope === "matches" && isUnfilteredPage1 ? response.total : null);
        const nextCatalogTotal =
          response.catalog_total ??
          (scope === "catalog" && isUnfilteredPage1 ? response.total : null);

        if (nextMatchesTotal != null) {
          setMatchesTotal(nextMatchesTotal);
          if (nextMatchesTotal > 0) {
            setColdStartBanner(false);
          }
        }
        if (nextCatalogTotal != null) {
          setCatalogTotal(nextCatalogTotal);
        }

        // UX2 Cold-start auto-fallback (0 clicks to value):
        // When user lands on /jobs without an explicit ?scope=matches pin and has
        // 0 ranked matches while the catalog has active jobs, switch to catalog
        // sorted by top_companies with a dismissible banner to run their first scan.
        if (
          scope === "matches" &&
          !isScopeExplicit &&
          !autoFallbackDoneRef.current &&
          (nextMatchesTotal ?? response.total) === 0 &&
          (nextCatalogTotal ?? 0) > 0
        ) {
          autoFallbackDoneRef.current = true;
          setColdStartBanner(true);
          updateParams(
            {
              scope: "catalog",
              sort: sortParam ?? "top_companies",
              min_score: undefined,
            },
            false,
            "replace",
          );
          return;
        }

        if (isUnfilteredPage1) {
          setBoundedMapEntry(jobsPageCache, cacheKey, response, pageCacheMax);
        }
        setJobs(response.jobs);
        setTotal(response.total);
        if (response.completed_at !== undefined) {
          setLastCompletedAt(response.completed_at ?? null);
        }
        setCatalogFilteredTotal(response.catalog_filtered_total ?? null);

        const scopeChanged = facetsScopeRef.current !== scope;
        if (response.tier_counts) {
          setTierCounts(response.tier_counts);
        } else if (scopeChanged) {
          setTierCounts(computeTierCounts(response.jobs));
        }
        if (response.source_counts) {
          setSourceCounts((current) =>
            !source || scopeChanged
              ? response.source_counts!
              : { ...current, ...response.source_counts },
          );
        } else if (scopeChanged) {
          setSourceCounts(computeSourceCounts(response.jobs));
        }
        facetsScopeRef.current = scope;
        setFacetsScope(scope);
        setLoading(false);
      })
      .catch((err) => {
        if (!active || controller.signal.aborted) return;
        if (err instanceof DOMException && err.name === "AbortError") return;
        setError(
          friendlyError(
            err,
            scope === "catalog"
              ? "Couldn't load the jobs catalog"
              : "Couldn't load your matches",
          ),
        );
        setLoading(false);
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [
    dateRange,
    effectivePageLimit,
    isScopeExplicit,
    locationFilter,
    page,
    pageCacheMax,
    reloadNonce,
    scope,
    scoreFilter,
    sort,
    sortParam,
    source,
    tiers,
    token,
    updateParams,
    urlQuery,
  ]);

  // Auto-load when matches were empty and a new run completes; otherwise keep list stable behind update pill.
  useEffect(() => {
    if (resultsVersion === previousResultsVersionRef.current) return;
    previousResultsVersionRef.current = resultsVersion;
    if (!loading && (matchesTotal ?? 0) === 0) {
      jobsPageCache.clear();
      setColdStartBanner(false);
      setReloadNonce((n) => n + 1);
      acknowledgeResultsUpdate();
    }
  }, [acknowledgeResultsUpdate, loading, matchesTotal, resultsVersion]);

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
    jobsPageCache.clear();
    setReloadNonce((n) => n + 1);
    acknowledgeResultsUpdate();
  }, [acknowledgeResultsUpdate]);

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
        setBoundedMapEntry(jobDetailCache, cacheKey, detail, detailCacheMax);
        setDetails((current) =>
          pruneRecordLru(current, jobId, detail, detailCacheMax),
        );
      } catch (err) {
        setDetailErrors((current) => ({
          ...current,
          [jobId]: friendlyError(err, "Couldn't load match details"),
        }));
      } finally {
        setDetailLoadingId((current) => (current === jobId ? null : current));
      }
    },
    [detailCacheMax, token],
  );

  const prefetchDetail = useCallback(
    (jobId: string) => {
      if (lowMemoryMode) return;
      const cacheKey = `${token}:${jobId}`;
      if (!token || jobDetailCache.has(cacheKey)) return;
      api.jobs
        .get(token, jobId)
        .then((detail) => {
          setBoundedMapEntry(jobDetailCache, cacheKey, detail, detailCacheMax);
          setDetails((current) =>
            current[jobId]
              ? current
              : pruneRecordLru(current, jobId, detail, detailCacheMax),
          );
        })
        .catch(() => undefined);
    },
    [detailCacheMax, lowMemoryMode, token],
  );

  const activeSourceCounts = useMemo(
    () => (facetsScope === scope ? sourceCounts : {}),
    [facetsScope, scope, sourceCounts],
  );
  const activeTierCounts = useMemo(
    () => (facetsScope === scope ? tierCounts : {}),
    [facetsScope, scope, tierCounts],
  );
  const hasTierCounts = Object.keys(activeTierCounts).length > 0;

  const sourceOptions = useMemo(() => {
    const entries = Object.entries(activeSourceCounts).sort(
      ([aName, aCount], [bName, bCount]) =>
        bCount - aCount || aName.localeCompare(bName),
    );
    if (
      source &&
      !entries.some(([name]) => name.toLowerCase() === source.toLowerCase())
    ) {
      entries.unshift([source, 0]);
    }
    return entries;
  }, [activeSourceCounts, source]);

  const locationQuickChips = useMemo(() => {
    const seen = new Set<string>();
    const merged: string[] = [];
    for (const loc of [...preferredLocations, ...DEFAULT_LOCATION_CHIPS]) {
      const key = loc.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(loc);
      if (merged.length >= 4) break;
    }
    return merged;
  }, [preferredLocations]);

  const activeScopeTotal =
    scope === "catalog"
      ? (catalogTotal ?? total)
      : (matchesTotal ?? total);
  const hiddenCount = useMemo(
    () => jobs.filter((item) => item.feedback?.value === "not_relevant").length,
    [jobs],
  );

  const effectiveTotal = showHidden
    ? hiddenCount
    : Math.max(0, total - hiddenCount);

  const totalPages = Math.max(
    1,
    Math.ceil(effectiveTotal / effectivePageLimit),
  );
  const safePage = Math.min(page, totalPages);

  const visibleJobs = useMemo(
    () =>
      showHidden
        ? jobs.filter((job) => job.feedback?.value === "not_relevant")
        : jobs.filter((job) => job.feedback?.value !== "not_relevant"),
    [jobs, showHidden],
  );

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

  const exportCount = effectiveTotal;

  const exportJobs = useCallback(async () => {
    if (!token || exporting || exportCount === 0) return;
    setExporting(true);
    setError(null);
    try {
      const { blob, filename } = await api.jobs.exportCsv(token, {
        scope,
        q: urlQuery.trim() || undefined,
        min_score:
          scope === "matches" ? scoreFromFilter(scoreFilter) : undefined,
        source: source || undefined,
        location: locationFilter || undefined,
        tiers: tiers || undefined,
        date_range: dateRange !== "any" ? dateRange : undefined,
        sort,
      });
      await saveDownload(blob, filename);
      toast({
        title: "CSV exported",
        description: `Downloaded ${exportCount.toLocaleString()} ${
          scope === "catalog" ? "catalog" : "ranked"
        } ${exportCount === 1 ? "role" : "roles"}.`,
        tone: "success",
      });
    } catch (err) {
      setError(friendlyError(err, "Couldn't export roles"));
    } finally {
      setExporting(false);
    }
  }, [
    dateRange,
    exportCount,
    exporting,
    locationFilter,
    scope,
    scoreFilter,
    sort,
    source,
    tiers,
    toast,
    token,
    urlQuery,
  ]);

  const updateJobFeedbackInState = useCallback(
    (jobId: string, nextFeedback: Job["feedback"]) => {
      setJobs((items) =>
        items.map((item) =>
          item.id === jobId ? { ...item, feedback: nextFeedback } : item,
        ),
      );
      jobsPageCache.clear();
    },
    [],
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

  const handleScopeChange = useCallback(
    (nextScope: JobsScope) => {
      if (nextScope === scope) return;
      setShowHidden(false);
      setSelectedJobId(null);
      if (nextScope === "matches") {
        setColdStartBanner(false);
      }
      // Preserve explicit user sort across scope switches; keep ?scope=matches
      // explicit when matchesTotal === 0 so cold-start auto-fallback doesn't override.
      const nextScopeParam =
        nextScope === "matches"
          ? (matchesTotal ?? 0) === 0
            ? "matches"
            : undefined
          : "catalog";
      updateParams(
        {
          scope: nextScopeParam,
          min_score:
            nextScope === "catalog"
              ? undefined
              : scoreFromFilter(scoreFilter),
          page: undefined,
        },
        true,
        "push",
      );
    },
    [matchesTotal, scope, scoreFilter, updateParams],
  );

  const clearAllFilters = useCallback(() => {
    setQuery("");
    setLocationInput("");
    setShowHidden(false);
    const next = new URLSearchParams(searchParams.toString());
    next.delete("q");
    next.delete("min_score");
    next.delete("tiers");
    next.delete("date_range");
    next.delete("source");
    next.delete("location");
    next.delete("page");
    const nextQuery = next.toString();
    router.push(nextQuery ? `${pathname}?${nextQuery}` : pathname, {
      scroll: false,
    });
  }, [pathname, router, searchParams]);

  const goToPage = useCallback(
    (targetPage: number) => {
      pendingScrollFocusRef.current = true;
      updateParams(
        { page: targetPage <= 1 ? undefined : targetPage },
        false,
        "push",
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
          if (token) {
            void api.extension
              .setActiveJob(token, {
                job_id: selectedJob.id,
                title: selectedJob.title,
                company: selectedJob.company,
                job_url: safeUrl,
              })
              .catch(() => {});
          }
          void openExternalUrl(safeUrl, { reuseTab: lowMemoryMode });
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
    lowMemoryMode,
    mobileDetailOpen,
    selectedJob,
    shortcutsOpen,
    submitFeedback,
    toggleTrackJob,
    token,
    visibleJobs,
  ]);

  const hasCrossScopeFilters = Boolean(
    urlQuery.trim() || tiers || dateRange !== "any" || source || locationFilter,
  );
  const hasActiveFilters = Boolean(
    query.trim() ||
      scoreFilter !== "all" ||
      tiers ||
      dateRange !== "any" ||
      source ||
      locationFilter,
  );
  const activeSecondaryFilterCount =
    (scoreFilter !== "all" ? 1 : 0) +
    (tiers ? 1 : 0) +
    (dateRange !== "any" ? 1 : 0) +
    (source ? 1 : 0) +
    (locationFilter ? 1 : 0);
  const extraCatalogMatches =
    scope === "matches" &&
    hasCrossScopeFilters &&
    catalogFilteredTotal != null &&
    catalogFilteredTotal > total
      ? catalogFilteredTotal - total
      : 0;
  const filteredBeforeHideCount = jobs.length;
  const hiddenMatchingCount = hiddenCount;

  const freshnessTimestamp = lastCompletedAt ?? latestRun?.finished_at ?? null;
  const freshness = formatRelativeTime(freshnessTimestamp);

  const rangeStart =
    effectiveTotal === 0 ? 0 : (safePage - 1) * effectivePageLimit + 1;
  const rangeEnd = Math.min(effectiveTotal, safePage * effectivePageLimit);

  const statusAnnouncement = loading
    ? scope === "catalog"
      ? "Loading jobs catalog"
      : "Loading matches"
    : `${effectiveTotal} ${
        scope === "catalog"
          ? effectiveTotal === 1
            ? "catalog role"
            : "catalog roles"
          : effectiveTotal === 1
            ? "match"
            : "matches"
      }${showHidden ? " hidden by feedback" : ""}`;

  const showPreliminaryBanner =
    isRunActive &&
    (phase === "phase1_ready" || phase === "phase2_enriching");

  return (
    <AppShell>
      {/* Compact wayfinding header (P1-1, P1-14) */}
      <header className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-xl font-semibold tracking-[-0.02em] text-foreground">
              {scope === "catalog" ? "Jobs Catalog" : "Matches"}
            </h1>
            {lowMemoryMode && (
              <Link
                href="/settings#performance-memory"
                title="Low Memory Mode active: reuses 1 Chrome tab for job links and limits caches. Click to change in Settings."
                className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-700 transition-colors hover:bg-emerald-500/15 dark:border-emerald-400/30 dark:text-emerald-300"
              >
                <Cpu className="size-3 shrink-0" aria-hidden="true" />
                Low Memory · 1-tab
              </Link>
            )}
          </div>
          <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
            {scope === "matches" && freshness ? (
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
                {effectiveTotal.toLocaleString()}
              </span>{" "}
              {showHidden
                ? effectiveTotal === 1
                  ? "hidden role"
                  : "hidden roles"
                : scope === "catalog"
                  ? effectiveTotal === 1
                    ? "catalog role"
                    : "catalog roles"
                  : effectiveTotal === 1
                    ? "role"
                    : "roles"}
              {sourceOptions.length > 1
                ? ` across ${sourceOptions.length} sources`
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
            disabled={!token || exportCount === 0 || exporting}
            aria-label={
              exportCount > 0
                ? `Export ${exportCount.toLocaleString()} ${
                    scope === "catalog" ? "catalog" : "ranked"
                  } roles as CSV`
                : "Export roles as CSV"
            }
          >
            <Download className="size-3.5" aria-hidden="true" />
            {exporting
              ? "Exporting…"
              : exportCount > 0
                ? `Export (${exportCount.toLocaleString()})`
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

      {/* Scope switcher: Ranked Matches vs All Jobs Catalog */}
      <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
        <div
          role="tablist"
          aria-label="Job search scope"
          className="inline-flex flex-wrap items-center gap-1 rounded-2xl border border-border/80 bg-muted/60 p-1"
        >
          <button
            type="button"
            role="tab"
            aria-selected={scope === "matches"}
            onClick={() => handleScopeChange("matches")}
            className={cn(
              "inline-flex min-h-9 items-center gap-2 rounded-xl px-3.5 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background sm:text-sm",
              scope === "matches"
                ? "bg-card text-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <Sparkles className="size-3.5 shrink-0" aria-hidden="true" />
            <span>Ranked Matches</span>
            {matchesTotal !== null && (
              <span
                className={cn(
                  "rounded-full px-2 py-0.5 text-[11px] font-semibold tabular-nums",
                  scope === "matches"
                    ? "bg-primary/10 text-primary dark:bg-indigo-500/20 dark:text-indigo-200"
                    : "bg-muted text-muted-foreground",
                )}
              >
                {matchesTotal.toLocaleString()}
              </span>
            )}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={scope === "catalog"}
            onClick={() => handleScopeChange("catalog")}
            className={cn(
              "inline-flex min-h-9 items-center gap-2 rounded-xl px-3.5 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background sm:text-sm",
              scope === "catalog"
                ? "bg-card text-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <Globe className="size-3.5 shrink-0" aria-hidden="true" />
            <span>All Jobs Catalog</span>
            {catalogTotal !== null && (
              <span
                className={cn(
                  "rounded-full px-2 py-0.5 text-[11px] font-semibold tabular-nums",
                  scope === "catalog"
                    ? "bg-primary/10 text-primary dark:bg-indigo-500/20 dark:text-indigo-200"
                    : "bg-muted text-muted-foreground",
                )}
              >
                {catalogTotal.toLocaleString()}
              </span>
            )}
          </button>
        </div>

        {scope === "catalog" && (
          <p className="text-xs text-muted-foreground">
            Searching all active listings across ingested boards &amp; sources
          </p>
        )}
      </div>

      {/* UX2 Cold-start auto-fallback callout banner */}
      {coldStartBanner &&
        scope === "catalog" &&
        (matchesTotal ?? 0) === 0 &&
        !isRunActive && (
          <div
            role="status"
            className="mt-4 flex flex-wrap items-center justify-between gap-2.5 rounded-2xl border border-primary/25 bg-primary/5 px-4 py-2.5 text-xs sm:text-sm"
          >
            <div className="flex min-w-0 items-center gap-2 text-foreground">
              <Sparkles
                className="size-4 shrink-0 text-primary"
                aria-hidden="true"
              />
              <span>
                Showing{" "}
                <span className="font-semibold tabular-nums">
                  {(catalogTotal ?? total).toLocaleString()}
                </span>{" "}
                active catalog roles sorted by top companies. Run a personalized
                scan to unlock <span className="font-medium">% match</span>{" "}
                scores.
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                className="h-8 rounded-xl px-3 text-xs"
                disabled={triggering || !token}
                onClick={() => void triggerRun()}
              >
                <RefreshCw
                  className={cn("size-3.5", triggering && "animate-spin")}
                  aria-hidden="true"
                />
                {triggering ? "Starting…" : "Run match scan"}
              </Button>
              <button
                type="button"
                aria-label="Dismiss catalog notice"
                onClick={() => setColdStartBanner(false)}
                className="inline-flex size-8 items-center justify-center rounded-xl text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <X className="size-3.5" aria-hidden="true" />
              </button>
            </div>
          </div>
        )}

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

      {/* Sticky filter toolbar + mobile collapsible disclosure + tier/location chips */}
      <section
        aria-label={
          scope === "catalog"
            ? "Filter and sort catalog jobs"
            : "Filter and sort matches"
        }
        className="surface-panel sticky top-16 z-20 mt-4 p-2.5 sm:p-3 lg:top-0"
      >
        <div className="flex flex-col gap-2 lg:flex-row lg:items-center">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <label className="relative min-w-0 flex-1">
              <Search
                className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
                aria-hidden="true"
              />
              <span className="sr-only">
                {scope === "catalog"
                  ? "Search all catalog jobs"
                  : "Search all matches"}
              </span>
              <Input
                ref={searchInputRef}
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={
                  scope === "catalog"
                    ? "Search catalog titles, companies, locations, or descriptions (/)"
                    : "Search roles, companies, locations, or descriptions (/)"
                }
                className="h-9 rounded-xl border-border/70 bg-muted/50 pl-9 shadow-none focus-visible:bg-card"
              />
            </label>

            {/* Mobile filter toggle keeps sticky bar compact on <640px */}
            <Button
              type="button"
              variant={
                mobileFiltersOpen || activeSecondaryFilterCount > 0
                  ? "secondary"
                  : "outline"
              }
              size="sm"
              aria-expanded={mobileFiltersOpen}
              onClick={() => setMobileFiltersOpen((open) => !open)}
              className="h-9 shrink-0 rounded-xl px-2.5 text-xs sm:hidden"
            >
              <Filter className="size-3.5" aria-hidden="true" />
              <span>Filters</span>
              {activeSecondaryFilterCount > 0 && (
                <span className="rounded-full bg-primary/15 px-1.5 py-0.25 text-[11px] font-semibold tabular-nums text-primary">
                  {activeSecondaryFilterCount}
                </span>
              )}
            </Button>
          </div>

          <div
            className={cn(
              "flex-wrap items-center gap-2",
              mobileFiltersOpen ? "flex" : "hidden sm:flex",
            )}
          >
            {scope === "matches" && (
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
            )}

            <label className="relative flex h-9 items-center">
              <MapPin
                className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
                aria-hidden="true"
              />
              <span className="sr-only">Filter by location</span>
              <Input
                type="search"
                value={locationInput}
                onChange={(event) => setLocationInput(event.target.value)}
                placeholder="Location"
                aria-label="Location filter"
                className="h-9 w-32 rounded-xl border-border bg-card pl-8 pr-2.5 text-xs shadow-none sm:w-36"
              />
            </label>

            <label className="flex h-9 items-center gap-1.5 rounded-xl border border-border bg-card px-2.5 text-xs font-medium text-muted-foreground focus-within:ring-2 focus-within:ring-ring focus-within:ring-offset-2 focus-within:ring-offset-background">
              <Clock3 className="size-3.5 shrink-0" aria-hidden="true" />
              <span className="sr-only">Posted within</span>
              <select
                value={dateRange}
                onChange={(event) =>
                  updateParams({
                    date_range:
                      event.target.value === "any"
                        ? undefined
                        : event.target.value,
                  })
                }
                aria-label="Recency filter"
                className="h-full bg-transparent py-1.5 leading-normal text-foreground outline-transparent"
              >
                {DATE_RANGE_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>

            {(sourceOptions.length > 0 || Boolean(source)) && (
              <label className="flex h-9 items-center gap-1.5 rounded-xl border border-border bg-card px-2.5 text-xs font-medium text-muted-foreground focus-within:ring-2 focus-within:ring-ring focus-within:ring-offset-2 focus-within:ring-offset-background">
                <span className="sr-only">Source</span>
                <select
                  value={source}
                  onChange={(event) =>
                    updateParams({ source: event.target.value || undefined })
                  }
                  aria-label="Job source filter"
                  className="h-full max-w-44 bg-transparent py-1.5 leading-normal text-foreground outline-transparent"
                >
                  <option value="">All sources</option>
                  {sourceOptions.map(([name, count]) => (
                    <option key={name} value={name}>
                      {formatSourceLabel(name)}
                      {count > 0 ? ` (${count.toLocaleString()})` : ""}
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
                    sort: event.target.value,
                  })
                }
                aria-label="Sort jobs"
                className="h-full bg-transparent py-1.5 leading-normal text-foreground outline-transparent"
              >
                <option value="match">Best match</option>
                <option value="top_companies">Top companies</option>
                <option value="newest">Newest</option>
                <option value="company">Company (A–Z)</option>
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

        {/* Company tier chips + quick location chips (collapsible on mobile) */}
        <div
          className={cn(
            "mt-2.5 flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2.5",
            mobileFiltersOpen ? "flex" : "hidden sm:flex",
          )}
        >
          <div
            role="group"
            aria-label="Company tier filter"
            className="flex flex-wrap items-center gap-1.5"
          >
            <span className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground">
              <Building2 className="size-3.5 shrink-0" aria-hidden="true" />
              <span>Tier:</span>
            </span>
            {TIER_FILTER_OPTIONS.map((option) => {
              const isSelected = tiers === option.value;
              const count =
                option.keys.length === 0
                  ? null
                  : hasTierCounts
                    ? option.keys.reduce(
                        (sum, key) => sum + (activeTierCounts[key] ?? 0),
                        0,
                      )
                    : null;
              return (
                <button
                  key={option.value || "all"}
                  type="button"
                  aria-pressed={isSelected}
                  onClick={() =>
                    updateParams({
                      tiers:
                        isSelected && option.value !== ""
                          ? undefined
                          : option.value || undefined,
                    })
                  }
                  className={cn(
                    "inline-flex min-h-7 items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
                    isSelected
                      ? "border-primary/40 bg-primary/10 text-primary dark:border-indigo-400/40 dark:bg-indigo-500/20 dark:text-indigo-200"
                      : "border-border/80 bg-card text-muted-foreground hover:border-primary/25 hover:text-foreground",
                  )}
                >
                  <span>{option.label}</span>
                  {count !== null && (
                    <span className="tabular-nums opacity-75">
                      {count.toLocaleString()}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          <div
            role="group"
            aria-label="Quick location filters"
            className="flex flex-wrap items-center gap-1.5"
          >
            <span className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground">
              <MapPin className="size-3 shrink-0" aria-hidden="true" />
              <span className="sr-only sm:not-sr-only">Location:</span>
            </span>
            {locationQuickChips.map((chip) => {
              const isSelected =
                locationFilter.toLowerCase() === chip.toLowerCase();
              return (
                <button
                  key={chip}
                  type="button"
                  aria-pressed={isSelected}
                  onClick={() => {
                    const nextVal = isSelected ? "" : chip;
                    setLocationInput(nextVal);
                    updateParams({ location: nextVal || undefined });
                  }}
                  className={cn(
                    "inline-flex min-h-7 items-center rounded-full border px-2.5 py-0.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
                    isSelected
                      ? "border-primary/40 bg-primary/10 text-primary dark:border-indigo-400/40 dark:bg-indigo-500/20 dark:text-indigo-200"
                      : "border-border/80 bg-card text-muted-foreground hover:border-primary/25 hover:text-foreground",
                  )}
                >
                  {chip}
                </button>
              );
            })}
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
            {tiers && (
              <span className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/60 py-0.5 pl-2.5 pr-1 text-xs font-medium text-foreground">
                {tierFilterLabel(tiers)}
                <button
                  type="button"
                  aria-label="Remove company tier filter"
                  onClick={() => updateParams({ tiers: undefined })}
                  className="inline-flex size-6 items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <X className="size-3" aria-hidden="true" />
                </button>
              </span>
            )}
            {dateRange !== "any" && (
              <span className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/60 py-0.5 pl-2.5 pr-1 text-xs font-medium text-foreground">
                Posted: {dateRangeLabel(dateRange)}
                <button
                  type="button"
                  aria-label="Remove recency filter"
                  onClick={() => updateParams({ date_range: undefined })}
                  className="inline-flex size-6 items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <X className="size-3" aria-hidden="true" />
                </button>
              </span>
            )}
            {source && (
              <span className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/60 py-0.5 pl-2.5 pr-1 text-xs font-medium text-foreground">
                Source: {formatSourceLabel(source)}
                <button
                  type="button"
                  aria-label={`Remove ${formatSourceLabel(source)} source filter`}
                  onClick={() => updateParams({ source: undefined })}
                  className="inline-flex size-6 items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <X className="size-3" aria-hidden="true" />
                </button>
              </span>
            )}
            {locationFilter && (
              <span className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/60 py-0.5 pl-2.5 pr-1 text-xs font-medium text-foreground">
                Location: {locationFilter}
                <button
                  type="button"
                  aria-label="Remove location filter"
                  onClick={() => {
                    setLocationInput("");
                    updateParams({ location: undefined });
                  }}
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

      {/* UX2 Inline Cross-Scope Expansion Bar */}
      {!loading && extraCatalogMatches > 0 && (
        <div
          role="status"
          className="mt-4 flex flex-wrap items-center justify-between gap-2.5 rounded-2xl border border-primary/25 bg-primary/5 px-4 py-2.5 text-xs sm:text-sm"
        >
          <div className="flex min-w-0 items-center gap-2 text-foreground">
            <Globe
              className="size-4 shrink-0 text-primary"
              aria-hidden="true"
            />
            <span>
              Showing{" "}
              <span className="font-semibold tabular-nums">
                {total.toLocaleString()}
              </span>{" "}
              ranked {total === 1 ? "match" : "matches"} ·{" "}
              <span className="font-semibold tabular-nums text-primary">
                {extraCatalogMatches.toLocaleString()} more
              </span>{" "}
              in All Jobs Catalog
            </span>
          </div>
          <Button
            type="button"
            size="sm"
            className="h-8 rounded-xl px-3 text-xs font-semibold"
            onClick={() => handleScopeChange("catalog")}
          >
            Expand to All Jobs
            <ArrowRight className="size-3.5" aria-hidden="true" />
          </Button>
        </div>
      )}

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

                {activeScopeTotal === 0 && !hasActiveFilters ? (
                  <>
                    <h3 className="mt-4 text-base font-semibold text-foreground">
                      {scope === "catalog"
                        ? "No catalog roles yet"
                        : "No ranked roles yet"}
                    </h3>
                    <p className="mx-auto mt-1 max-w-md text-sm text-muted-foreground">
                      {scope === "catalog"
                        ? "Run a search to ingest open listings from job boards and company ATS feeds."
                        : "Run a search to discover and rank open roles matched to your resume and preferences."}
                    </p>
                    <div className="mt-5 flex flex-wrap justify-center gap-2">
                      <Button
                        type="button"
                        className="rounded-xl"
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
                      {scope === "matches" && (catalogTotal ?? 0) > 0 && (
                        <Button
                          type="button"
                          variant="outline"
                          className="rounded-xl"
                          onClick={() => handleScopeChange("catalog")}
                        >
                          <Globe className="size-4" aria-hidden="true" />
                          Browse All Jobs Catalog (
                          {(catalogTotal ?? 0).toLocaleString()})
                        </Button>
                      )}
                    </div>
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
                    <div className="mt-5 flex flex-wrap justify-center gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        className="rounded-xl"
                        onClick={clearAllFilters}
                      >
                        Clear filters
                      </Button>
                      {scope === "matches" &&
                        (catalogTotal ?? 0) > (matchesTotal ?? 0) && (
                          <Button
                            type="button"
                            variant="ghost"
                            className="rounded-xl"
                            onClick={() => handleScopeChange("catalog")}
                          >
                            <Globe className="size-4" aria-hidden="true" />
                            Search All Jobs Catalog
                          </Button>
                        )}
                    </div>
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
          {!loading && effectiveTotal > effectivePageLimit && (
            <footer className="mt-6 flex flex-wrap items-center justify-between gap-3 border-t border-border/70 pt-4">
              <p className="text-sm text-muted-foreground">
                Showing{" "}
                <span className="font-medium tabular-nums text-foreground">
                  {rangeStart.toLocaleString()}–{rangeEnd.toLocaleString()}
                </span>{" "}
                of{" "}
                <span className="font-medium tabular-nums text-foreground">
                  {effectiveTotal.toLocaleString()}
                </span>{" "}
                <span className="tabular-nums">
                  · Page {safePage.toLocaleString()} of{" "}
                  {totalPages.toLocaleString()}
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
