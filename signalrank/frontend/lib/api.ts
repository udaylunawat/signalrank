import type {
  Application,
  ApplicationStatus,
  JobDetail,
  JobFeedback,
  JobFeedbackReason,
  JobFeedbackValue,
  JobListParams,
  JobsResponse,
  OnboardingResumeResponse,
  OnboardingStatus,
  Profile,
  ProfileResponse,
  ProfileUpdate,
  Run,
  DesktopStatus,
  AutofillFacts,
  QaEntry,
  ActiveJobContext,
  ExtensionBundle,
  ExtensionStatus,
  ExtensionPairCodeResponse,
} from "@/types";

function isDesktopApiMode() {
  return (
    process.env.SIGNALRANK_MODE === "desktop" ||
    process.env.NEXT_PUBLIC_SIGNALRANK_MODE === "desktop" ||
    (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window)
  );
}

function baseUrl() {
  if (typeof window !== "undefined") return "/api/backend";
  const configured =
    process.env.BACKEND_URL ??
    process.env.API_URL_SERVER ??
    process.env.NEXT_PUBLIC_API_URL;
  const desktopMode =
    process.env.SIGNALRANK_MODE === "desktop" ||
    process.env.NEXT_PUBLIC_SIGNALRANK_MODE === "desktop";
  if (desktopMode && !configured) {
    throw new Error("BACKEND_URL is required in desktop mode");
  }
  return (configured ?? "http://localhost:8000").replace(/\/+$/, "");
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const LONG_REQUEST_TIMEOUT_MS = 120_000;

async function fetchWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit = {},
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
) {
  const timeoutController = new AbortController();
  const timeout = setTimeout(() => timeoutController.abort(), timeoutMs);
  const signal = init.signal
    ? AbortSignal.any([init.signal, timeoutController.signal])
    : timeoutController.signal;
  try {
    return await fetch(input, { ...init, signal });
  } catch (error) {
    if (timeoutController.signal.aborted && !init.signal?.aborted) {
      throw new ApiError(
        504,
        isDesktopApiMode()
          ? "The local service took too long to respond. Try again."
          : "SignalRank is taking too long to respond. Try again.",
      );
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

async function errorDetail(res: Response) {
  const fallback = `Request failed with status ${res.status}`;
  try {
    const body = await res.json();
    if (typeof body?.detail === "string") return body.detail;
  } catch {
    return fallback;
  }
  return fallback;
}

async function request<T>(
  path: string,
  options: RequestInit & { token?: string; timeoutMs?: number } = {},
): Promise<T> {
  const { token, timeoutMs, ...init } = options;
  const headers: Record<string, string> = {
    ...(init.headers as Record<string, string>),
  };
  if (token) headers["Authorization"] = `Bearer ${token}`;
  if (
    typeof window === "undefined" &&
    process.env.SIGNALRANK_MODE === "desktop" &&
    process.env.SIGNALRANK_DESKTOP_BOOTSTRAP_TOKEN
  ) {
    headers["X-SignalRank-Desktop-Token"] =
      process.env.SIGNALRANK_DESKTOP_BOOTSTRAP_TOKEN;
  }
  if (!(init.body instanceof FormData)) {
    headers["Content-Type"] = "application/json";
  }

  const res = await fetchWithTimeout(
    `${baseUrl()}${path}`,
    { ...init, headers, cache: "no-store" },
    timeoutMs,
  );
  if (!res.ok) {
    throw new ApiError(res.status, await errorDetail(res));
  }
  if (res.status === 204) return undefined as T;
  return res.json();
}

async function download(
  path: string,
  token: string,
  fallbackFilename: string,
  options: { signal?: AbortSignal } = {},
) {
  const res = await fetchWithTimeout(
    `${baseUrl()}${path}`,
    {
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store",
      signal: options.signal,
    },
    LONG_REQUEST_TIMEOUT_MS,
  );
  if (!res.ok) {
    throw new ApiError(res.status, await errorDetail(res));
  }
  const disposition = res.headers.get("Content-Disposition") ?? "";
  const filename =
    disposition.match(/filename="?([^";]+)"?/i)?.[1] ?? fallbackFilename;
  return { blob: await res.blob(), filename };
}

function buildJobsQuery(params: JobListParams & { run_id?: string } = {}) {
  const query = new URLSearchParams();
  if (params.scope) query.set("scope", params.scope);
  if (params.q !== undefined && params.q !== "") query.set("q", params.q);
  if (params.sort) query.set("sort", params.sort);
  if (params.tiers) query.set("tiers", params.tiers);
  if (params.source) query.set("source", params.source);
  if (params.location) query.set("location", params.location);
  if (params.date_range && params.date_range !== "any") {
    query.set("date_range", params.date_range);
  }
  if (params.min_score !== undefined) {
    query.set("min_score", String(params.min_score));
  }
  if (params.page !== undefined) query.set("page", String(params.page));
  if (params.limit !== undefined) query.set("limit", String(params.limit));
  if (params.run_id) query.set("run_id", params.run_id);
  return query.size ? `?${query.toString()}` : "";
}

const resumeEndpoints = {
  tailor: (
    token: string,
    data: { job_id: string; template: string },
    options: { signal?: AbortSignal } = {},
  ) =>
    request<{
      status: "ok";
      job_id: string;
      template: string;
      pdf_available: boolean;
    }>("/api/resume/tailor", {
      method: "POST",
      token,
      body: JSON.stringify(data),
      timeoutMs: LONG_REQUEST_TIMEOUT_MS,
      signal: options.signal,
    }),
  download: (
    token: string,
    jobId: string,
    options: { signal?: AbortSignal } = {},
  ) =>
    download(
      `/api/resume/tailor/${jobId}`,
      token,
      `tailored-resume-${jobId.slice(0, 8)}.pdf`,
      options,
    ),
  email: (
    token: string,
    data: { job_id: string; recipient_name: string },
    options: { signal?: AbortSignal } = {},
  ) =>
    request<{ subject: string; body: string }>("/api/resume/email", {
      method: "POST",
      token,
      body: JSON.stringify(data),
      timeoutMs: LONG_REQUEST_TIMEOUT_MS,
      signal: options.signal,
    }),
};

export const api = {
  desktop: {
    status: (token?: string) =>
      request<DesktopStatus>("/api/desktop/status", { token }),
    session: () =>
      request<{ access_token: string; token_type: "bearer" }>(
        "/api/desktop/session",
        { method: "POST" },
      ),
    saveProviderKey: (apiKey: string, token?: string) =>
      request<{
        status: "ok";
        provider: "openrouter";
        persistence: "credential_store" | "session";
      }>("/api/desktop/provider-key", {
        method: "POST",
        token,
        body: JSON.stringify({ provider: "openrouter", api_key: apiKey }),
      }),
    restoreProviderKey: (token?: string) =>
      request<{ status: "ok"; provider: "openrouter" }>(
        "/api/desktop/provider-key/restore",
        { method: "POST", token },
      ),
    deleteProviderKey: (token?: string) =>
      request<void>("/api/desktop/provider-key", {
        method: "DELETE",
        token,
      }),
  },

  auth: {
    register: (email: string, password: string) =>
      request<{ id: string; email: string }>("/api/auth/register", {
        method: "POST",
        body: JSON.stringify({ email, password }),
      }),
    login: (email: string, password: string) =>
      request<{ access_token: string; token_type: string }>("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ email, password }),
      }),
  },

  profile: {
    get: (token: string) =>
      request<ProfileResponse & { profile: (Profile & { deep_search?: boolean }) | null }>(
        "/api/profile",
        { token },
      ),
    patch: (token: string, data: ProfileUpdate) =>
      request<{ status: string }>("/api/profile", {
        method: "PATCH",
        token,
        body: JSON.stringify(data),
      }),
  },

  jobs: {
    list: (
      token: string,
      params: JobListParams & { run_id?: string } = {},
      options: { signal?: AbortSignal } = {},
    ) => {
      const suffix = buildJobsQuery(params);
      return request<JobsResponse>(`/api/jobs${suffix}`, {
        token,
        signal: options.signal,
      });
    },
    get: (token: string, id: string, options: { signal?: AbortSignal } = {}) =>
      request<JobDetail>(`/api/jobs/${id}`, { token, signal: options.signal }),
    exportCsv: (
      token: string,
      params?: JobListParams & { run_id?: string },
      options: { signal?: AbortSignal } = {},
    ) => {
      const suffix = params ? buildJobsQuery(params) : "";
      return download(
        `/api/jobs/export.csv${suffix}`,
        token,
        "signalrank-jobs.csv",
        options,
      );
    },
    feedback: (
      token: string,
      id: string,
      value: JobFeedbackValue,
      reason?: JobFeedbackReason,
    ) =>
      request<JobFeedback>(`/api/jobs/${id}/feedback`, {
        method: "PUT",
        token,
        body: JSON.stringify({ value, reason }),
      }),
    clearFeedback: (token: string, id: string) =>
      request<void>(`/api/jobs/${id}/feedback`, { method: "DELETE", token }),
  },

  runs: {
    trigger: (token: string) =>
      request<{ run_id: string; status: string }>("/api/runs/trigger", {
        method: "POST",
        token,
      }),
    latest: (token: string, options: { signal?: AbortSignal } = {}) =>
      request<Run>("/api/runs/latest", { token, signal: options.signal }),
    status: (
      token: string,
      runId: string,
      options: { signal?: AbortSignal } = {},
    ) => request<Run>(`/api/runs/${runId}/status`, { token, signal: options.signal }),
    subscribeEvents: async (
      token: string,
      runId: string,
      onEvent: (eventName: string, payload: Record<string, unknown>) => void,
      options: { signal?: AbortSignal } = {},
    ) => {
      const res = await fetch(`${baseUrl()}/api/runs/${runId}/events`, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "text/event-stream",
        },
        cache: "no-store",
        signal: options.signal,
      });
      if (!res.ok || !res.body) {
        throw new ApiError(res.status, await errorDetail(res));
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let currentEvent = "message";
      let dataLines: string[] = [];

      const flush = () => {
        if (dataLines.length === 0) {
          currentEvent = "message";
          return;
        }
        const raw = dataLines.join("\n");
        dataLines = [];
        const eventName = currentEvent;
        currentEvent = "message";
        try {
          const parsed = JSON.parse(raw) as Record<string, unknown>;
          onEvent(eventName, parsed);
        } catch {
          // Ignore malformed JSON frames
        }
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          flush();
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (line === "") {
            flush();
          } else if (line.startsWith(":")) {
            // Heartbeat comment
          } else if (line.startsWith("event:")) {
            currentEvent = line.slice(6).trim() || "message";
          } else if (line.startsWith("data:")) {
            dataLines.push(line.slice(5).trimStart());
          }
        }
      }
    },
  },

  applications: {
    list: (token: string) =>
      request<Application[]>("/api/applications", { token }),
    create: (token: string, data: Partial<Application>) =>
      request<{ id: string; status: ApplicationStatus }>("/api/applications", {
        method: "POST",
        token,
        body: JSON.stringify(data),
      }),
    update: (token: string, id: string, data: Partial<Application>) =>
      request<{ status: "updated" }>(`/api/applications/${id}`, {
        method: "PATCH",
        token,
        body: JSON.stringify(data),
      }),
    delete: (token: string, id: string) =>
      request<void>(`/api/applications/${id}`, {
        method: "DELETE",
        token,
      }),
  },

  resume: resumeEndpoints,
  applicationKit: resumeEndpoints,

  onboarding: {
    status: (token: string) =>
      request<OnboardingStatus>("/api/onboarding/status", { token }),
    uploadResume: (token: string, file: File) => {
      const form = new FormData();
      form.append("file", file);
      return request<OnboardingResumeResponse>("/api/onboarding/resume", {
        method: "POST",
        token,
        body: form,
        timeoutMs: LONG_REQUEST_TIMEOUT_MS,
      });
    },
    retryResume: (token: string) =>
      request<OnboardingResumeResponse>("/api/onboarding/resume/retry", {
        method: "POST",
        token,
        timeoutMs: LONG_REQUEST_TIMEOUT_MS,
      }),
    refine: (token: string, question_id: string, answer: string | string[]) =>
      request<{ status: string }>("/api/onboarding/refine", {
        method: "POST",
        token,
        body: JSON.stringify({ question_id, answer }),
        timeoutMs: LONG_REQUEST_TIMEOUT_MS,
      }),
  },

  extension: {
    status: (token: string) =>
      request<ExtensionStatus>("/api/extension/status", { token }),
    createToken: (token: string) =>
      request<{ token: string; id: string }>("/api/extension/token", {
        method: "POST",
        token,
      }),
    revokeTokens: (token: string, tokenId?: string) =>
      request<{ status: string }>(
        tokenId
          ? `/api/extension/token?token_id=${encodeURIComponent(tokenId)}`
          : "/api/extension/token",
        {
          method: "DELETE",
          token,
        },
      ),
    createPairCode: (token: string) =>
      request<ExtensionPairCodeResponse>("/api/extension/pair/code", {
        method: "POST",
        token,
      }),
    bundle: (token: string) =>
      request<ExtensionBundle>("/api/extension/bundle", { token }),
    updateFacts: (token: string, facts: AutofillFacts) =>
      request<{ autofill_facts: AutofillFacts }>("/api/extension/facts", {
        method: "PUT",
        token,
        body: JSON.stringify(facts),
      }),
    upsertQa: (
      token: string,
      data: { id?: string; question: string; answer: string; tags?: string[] },
    ) =>
      request<{ item: QaEntry; qa_bank: QaEntry[] }>("/api/extension/qa", {
        method: "PUT",
        token,
        body: JSON.stringify(data),
      }),
    deleteQa: (token: string, id: string) =>
      request<void>(`/api/extension/qa/${encodeURIComponent(id)}`, {
        method: "DELETE",
        token,
      }),
    setActiveJob: (
      token: string,
      data: {
        job_id: string;
        title?: string;
        company?: string;
        job_url?: string;
      },
    ) =>
      request<{ active_job: ActiveJobContext }>("/api/extension/active-job", {
        method: "POST",
        token,
        body: JSON.stringify(data),
      }),
  },
};

export const getJobs = api.jobs.list;
