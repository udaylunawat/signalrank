"use client";

import * as React from "react";
import { useSession } from "next-auth/react";
import { api, ApiError } from "@/lib/api";
import {
  friendlyError,
  type FriendlyErrorResult,
  type RunPhase,
} from "@/lib/ui-constants";
import { useToast } from "@/components/ui/toast";
import type { Run } from "@/types";

const ACTIVE_STATUSES = new Set<Run["status"]>(["pending", "running"]);

function derivePhase(run: Run | null, explicitPhase?: RunPhase | null): RunPhase {
  if (!run) return "idle";
  if (run.status === "pending") return "queued";
  if (run.status === "running") {
    if (explicitPhase === "phase1_ready" || explicitPhase === "phase2_enriching") {
      return explicitPhase;
    }
    const stage = run.stage?.toLowerCase() ?? "";
    if (stage.includes("phase2") || stage.includes("enrich") || stage.includes("refin")) {
      return "phase2_enriching";
    }
    if (stage.includes("phase1")) {
      return "phase1_ready";
    }
    return "searching";
  }
  if (run.status === "success") return "complete";
  if (run.status === "partial") return "partial";
  if (run.status === "failed") return "failed";
  if (run.status === "cancelled") return "cancelled";
  return "idle";
}

function computeElapsedSeconds(run: Run | null, fallbackStartMs: number | null): number {
  if (!run || !ACTIVE_STATUSES.has(run.status)) return 0;
  const parsedStart = run.started_at ? Date.parse(run.started_at) : Number.NaN;
  const startMs = Number.isNaN(parsedStart)
    ? fallbackStartMs ?? Date.now()
    : parsedStart;
  return Math.max(0, Math.floor((Date.now() - startMs) / 1000));
}

export interface RunStateContextValue {
  latestRun: Run | null;
  activeRun: Run | null;
  isRunActive: boolean;
  isLoadingRun: boolean;
  triggering: boolean;
  phase: RunPhase;
  elapsedSeconds: number;
  pendingResultsUpdate: boolean;
  pendingResultsCount: number | null;
  resultsVersion: number;
  runFetchError: FriendlyErrorResult | null;
  runError: FriendlyErrorResult | null;
  triggerRun: (opts?: { silent?: boolean }) => Promise<Run | null>;
  acknowledgeResultsUpdate: () => void;
  refreshRun: () => Promise<Run | null>;
}

const defaultRunState: RunStateContextValue = {
  latestRun: null,
  activeRun: null,
  isRunActive: false,
  isLoadingRun: false,
  triggering: false,
  phase: "idle",
  elapsedSeconds: 0,
  pendingResultsUpdate: false,
  pendingResultsCount: null,
  resultsVersion: 0,
  runFetchError: null,
  runError: null,
  triggerRun: async () => null,
  acknowledgeResultsUpdate: () => {},
  refreshRun: async () => null,
};

const RunStateContext = React.createContext<RunStateContextValue>(defaultRunState);

export function RunStateProvider({ children }: { children: React.ReactNode }) {
  const { data: session, status } = useSession();
  const { toast } = useToast();
  const token = (session as { accessToken?: string } | null)?.accessToken ?? "";

  const [latestRun, setLatestRun] = React.useState<Run | null>(null);
  const [explicitPhase, setExplicitPhase] = React.useState<RunPhase | null>(null);
  const [isLoadingRun, setIsLoadingRun] = React.useState(false);
  const [triggering, setTriggering] = React.useState(false);
  const [elapsedSeconds, setElapsedSeconds] = React.useState(0);
  const [pendingResultsUpdate, setPendingResultsUpdate] = React.useState(false);
  const [pendingResultsCount, setPendingResultsCount] = React.useState<number | null>(null);
  const [resultsVersion, setResultsVersion] = React.useState(0);
  const [runFetchError, setRunFetchError] = React.useState<FriendlyErrorResult | null>(null);
  const [runError, setRunError] = React.useState<FriendlyErrorResult | null>(null);

  const localStartMsRef = React.useRef<number | null>(null);
  const lastFetchedTokenRef = React.useRef<string>("");

  const isRunActive = Boolean(latestRun && ACTIVE_STATUSES.has(latestRun.status));
  const activeRun = isRunActive ? latestRun : null;
  const runId = latestRun?.run_id;
  const phase = React.useMemo(
    () => derivePhase(latestRun, explicitPhase),
    [explicitPhase, latestRun],
  );

  const refreshRun = React.useCallback(async (): Promise<Run | null> => {
    if (!token) return null;
    setIsLoadingRun(true);
    try {
      const run = await api.runs.latest(token);
      setLatestRun(run);
      setRunFetchError(null);
      if (!ACTIVE_STATUSES.has(run.status)) {
        setExplicitPhase(null);
      }
      return run;
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        setLatestRun(null);
        setRunFetchError(null);
        return null;
      }
      setRunFetchError(friendlyError(err, "Couldn't check search status"));
      return null;
    } finally {
      setIsLoadingRun(false);
    }
  }, [token]);

  // Initial load whenever an authenticated token becomes available
  React.useEffect(() => {
    if (status !== "authenticated" || !token) {
      if (status === "unauthenticated") {
        lastFetchedTokenRef.current = "";
        setLatestRun(null);
        setExplicitPhase(null);
        setPendingResultsUpdate(false);
        setPendingResultsCount(null);
        setRunFetchError(null);
        setRunError(null);
      }
      return;
    }
    if (lastFetchedTokenRef.current === token) return;
    lastFetchedTokenRef.current = token;
    void refreshRun();
  }, [refreshRun, status, token]);

  // Elapsed timer while a run is active
  React.useEffect(() => {
    if (!isRunActive || !latestRun) {
      setElapsedSeconds(0);
      localStartMsRef.current = null;
      return;
    }
    if (localStartMsRef.current == null) {
      localStartMsRef.current = Date.now();
    }
    const update = () => {
      setElapsedSeconds(computeElapsedSeconds(latestRun, localStartMsRef.current));
    };
    update();
    const interval = window.setInterval(update, 1000);
    return () => window.clearInterval(interval);
  }, [isRunActive, latestRun]);

  // SSE subscription + clean polling fallback when a run is active
  React.useEffect(() => {
    if (!token || !runId || !isRunActive) return;
    const activeRunId = runId;
    let mounted = true;
    let sawComplete = false;
    let pollTimeout: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();

    const handleTerminalRun = (finishedRun: Run) => {
      setLatestRun(finishedRun);
      setExplicitPhase(null);
      if (finishedRun.status === "success" || finishedRun.status === "partial") {
        setPendingResultsUpdate(true);
        setPendingResultsCount(finishedRun.job_count ?? null);
        setResultsVersion((v) => v + 1);
        toast({
          id: `run-complete-${finishedRun.run_id}`,
          title:
            finishedRun.status === "partial"
              ? "Search finished with partial coverage"
              : "Rankings refined",
          description:
            finishedRun.job_count != null
              ? `${finishedRun.job_count} roles ranked and ready to review.`
              : "Your matches have been updated.",
          tone: finishedRun.status === "partial" ? "warning" : "success",
        });
      } else if (finishedRun.status === "failed") {
        const parsedErr = friendlyError(
          finishedRun.failure_reason ||
            finishedRun.error_summary ||
            "The search could not finish before new matches were ready.",
        );
        setRunError(parsedErr);
        toast({
          id: `run-failed-${finishedRun.run_id}`,
          title: "Search could not finish",
          description: parsedErr.message,
          tone: "danger",
        });
      }
    };

    async function pollFallback() {
      if (!mounted) return;
      try {
        const nextRun = await api.runs.status(token, activeRunId, {
          signal: controller.signal,
        });
        if (!mounted) return;
        setRunFetchError(null);
        if (ACTIVE_STATUSES.has(nextRun.status)) {
          setLatestRun(nextRun);
          pollTimeout = setTimeout(pollFallback, 2500);
          return;
        }
        sawComplete = true;
        handleTerminalRun(nextRun);
      } catch {
        if (mounted && !controller.signal.aborted) {
          pollTimeout = setTimeout(pollFallback, 4000);
        }
      }
    }

    api.runs
      .subscribeEvents(
        token,
        activeRunId,
        (eventName, payload) => {
          if (!mounted) return;
          const payloadStatus = payload.status as Run["status"] | undefined;
          const payloadJobCount = payload.job_count as number | null | undefined;
          setRunFetchError(null);
          setLatestRun((prev) => {
            const nextStatus = payloadStatus ?? prev?.status ?? "running";
            return {
              ...(prev ?? ({ run_id: activeRunId, status: nextStatus } as Run)),
              run_id: activeRunId,
              status: nextStatus,
              stage:
                (payload.stage as string | null | undefined) ?? prev?.stage,
              progress:
                (payload.progress as number | null | undefined) ??
                prev?.progress,
              job_count: payloadJobCount ?? prev?.job_count ?? null,
              error_summary:
                (payload.error_summary as string | null | undefined) ??
                prev?.error_summary,
              finished_at:
                (payload.finished_at as string | null | undefined) ??
                prev?.finished_at ??
                null,
            };
          });

          if (eventName === "phase1_ready") {
            setExplicitPhase("phase1_ready");
            setPendingResultsUpdate(true);
            setPendingResultsCount(payloadJobCount ?? null);
            setResultsVersion((v) => v + 1);
          } else if (eventName === "results_updated") {
            setExplicitPhase("phase2_enriching");
            setPendingResultsUpdate(true);
            setPendingResultsCount(payloadJobCount ?? null);
            setResultsVersion((v) => v + 1);
          } else if (eventName === "complete") {
            sawComplete = true;
            // Fetch final full run record (includes source_stats, cached/stale flags)
            api.runs
              .status(token, activeRunId, { signal: controller.signal })
              .then((fullRun) => {
                if (mounted) handleTerminalRun(fullRun);
              })
              .catch(() => {
                if (!mounted) return;
                const fallbackStatus = payloadStatus ?? "success";
                handleTerminalRun({
                  run_id: activeRunId,
                  status: fallbackStatus,
                  started_at: null,
                  finished_at:
                    (payload.finished_at as string | null | undefined) ??
                    new Date().toISOString(),
                  job_count: payloadJobCount ?? null,
                  error_summary:
                    (payload.error_summary as string | null | undefined) ?? null,
                });
              });
          }
        },
        { signal: controller.signal },
      )
      .then(() => {
        if (mounted && !sawComplete && !controller.signal.aborted) {
          pollTimeout = setTimeout(pollFallback, 1000);
        }
      })
      .catch(() => {
        if (mounted && !controller.signal.aborted && !sawComplete) {
          pollTimeout = setTimeout(pollFallback, 1000);
        }
      });

    return () => {
      mounted = false;
      controller.abort();
      if (pollTimeout) clearTimeout(pollTimeout);
    };
  }, [isRunActive, runId, toast, token]);

  const triggerRun = React.useCallback(
    async (opts?: { silent?: boolean }): Promise<Run | null> => {
      if (!token || triggering || isRunActive) return null;
      setTriggering(true);
      setRunError(null);
      setRunFetchError(null);
      try {
        const response = await api.runs.trigger(token);
        const optimisticRun: Run = {
          run_id: response.run_id,
          status: (response.status as Run["status"]) || "pending",
          started_at: new Date().toISOString(),
          finished_at: null,
          job_count: null,
          stage: "planning",
          progress: null,
        };
        localStartMsRef.current = Date.now();
        setExplicitPhase(null);
        setPendingResultsUpdate(false);
        setPendingResultsCount(null);
        setLatestRun(optimisticRun);
        if (!opts?.silent) {
          toast({
            id: `run-started-${response.run_id}`,
            title: "Refreshing your matches",
            description: "We'll notify you as soon as updated rankings are ready.",
          });
        }
        return optimisticRun;
      } catch (err) {
        const parsed = friendlyError(err, "Couldn't start a new search");
        setRunError(parsed);
        if (!opts?.silent) {
          toast({
            title: "Couldn't start search",
            description: parsed.message,
            tone: "danger",
          });
        }
        return null;
      } finally {
        setTriggering(false);
      }
    },
    [isRunActive, toast, token, triggering],
  );

  const acknowledgeResultsUpdate = React.useCallback(() => {
    setPendingResultsUpdate(false);
    setPendingResultsCount(null);
  }, []);

  const value = React.useMemo<RunStateContextValue>(
    () => ({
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
    }),
    [
      acknowledgeResultsUpdate,
      activeRun,
      elapsedSeconds,
      isLoadingRun,
      isRunActive,
      latestRun,
      pendingResultsCount,
      pendingResultsUpdate,
      phase,
      refreshRun,
      resultsVersion,
      runError,
      runFetchError,
      triggerRun,
      triggering,
    ],
  );

  return (
    <RunStateContext.Provider value={value}>
      {children}
    </RunStateContext.Provider>
  );
}

export function useRunState(): RunStateContextValue {
  return React.useContext(RunStateContext);
}
