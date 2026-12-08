import type { ExtensionBundle, QaEntry } from "./engine/types";
import {
  BUNDLE_TTL_MS,
  STORAGE_KEYS,
  type ExtensionStateResponse,
  type PrefetchedPdf,
  type RuntimeRequest,
  type StoredAuth
} from "./shared/protocol";

const DEFAULT_API_BASE = "http://127.0.0.1:8000";
const LOW_MEMORY_STORAGE_KEY = "sr_low_memory_mode";

async function getLowMemoryMode(): Promise<boolean> {
  const res = await chrome.storage.local.get(LOW_MEMORY_STORAGE_KEY);
  return Boolean(res[LOW_MEMORY_STORAGE_KEY]);
}

async function refreshLowMemoryMode(auth: StoredAuth): Promise<boolean> {
  try {
    const resp = await fetch(`${auth.apiBaseUrl}/api/extension/status`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${auth.token}`
      }
    });
    if (!resp.ok) return await getLowMemoryMode();
    const data = (await resp.json()) as { effective_low_memory_mode?: boolean };
    const effective = Boolean(data.effective_low_memory_mode);
    await chrome.storage.local.set({ [LOW_MEMORY_STORAGE_KEY]: effective });
    return effective;
  } catch {
    return await getLowMemoryMode();
  }
}

function normalizeBaseUrl(url?: string): string {
  const raw = (url || DEFAULT_API_BASE).trim();
  return raw.replace(/\/+$/, "");
}

async function getAuth(): Promise<StoredAuth | null> {
  const res = await chrome.storage.local.get(STORAGE_KEYS.AUTH);
  return (res[STORAGE_KEYS.AUTH] as StoredAuth | undefined) ?? null;
}

async function getBundleCache(): Promise<{ bundle: ExtensionBundle | null; fetchedAt: number }> {
  const res = await chrome.storage.local.get([STORAGE_KEYS.BUNDLE, STORAGE_KEYS.BUNDLE_FETCHED_AT]);
  return {
    bundle: (res[STORAGE_KEYS.BUNDLE] as ExtensionBundle | undefined) ?? null,
    fetchedAt: (res[STORAGE_KEYS.BUNDLE_FETCHED_AT] as number | undefined) ?? 0
  };
}

async function getPrefetchedPdf(): Promise<PrefetchedPdf | null> {
  if (!chrome.storage.session) return null;
  const res = await chrome.storage.session.get(STORAGE_KEYS.PREFETCHED_PDF);
  return (res[STORAGE_KEYS.PREFETCHED_PDF] as PrefetchedPdf | undefined) ?? null;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

function extractFilenameFromHeader(header: string | null, fallback: string): string {
  if (!header) return fallback;
  const match = header.match(/filename\*?=(?:UTF-8''|")?([^";\n]+)/i);
  if (match && match[1]) {
    return decodeURIComponent(match[1].replace(/"/g, "").trim());
  }
  return fallback;
}

async function prefetchPdfForJob(
  auth: StoredAuth,
  jobId: string,
  pdfUrl?: string
): Promise<PrefetchedPdf | null> {
  try {
    const path =
      pdfUrl && pdfUrl.startsWith("/") ? pdfUrl : `/api/resume/tailor/${encodeURIComponent(jobId)}`;
    const resp = await fetch(`${auth.apiBaseUrl}${path}`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${auth.token}`
      }
    });
    if (!resp.ok) return null;

    const buf = await resp.arrayBuffer();
    if (buf.byteLength === 0) return null;

    const filename = extractFilenameFromHeader(
      resp.headers.get("content-disposition"),
      `SignalRank_Resume_${jobId}.pdf`
    );
    const pdf: PrefetchedPdf = {
      jobId,
      filename,
      base64: arrayBufferToBase64(buf),
      fetchedAt: Date.now()
    };
    if (chrome.storage.session) {
      await chrome.storage.session.set({ [STORAGE_KEYS.PREFETCHED_PDF]: pdf });
    }
    return pdf;
  } catch {
    return null;
  }
}

let inflightSync: Promise<ExtensionBundle | null> | null = null;

async function syncBundle(auth: StoredAuth): Promise<ExtensionBundle | null> {
  if (inflightSync) return inflightSync;

  inflightSync = (async () => {
    try {
      const resp = await fetch(`${auth.apiBaseUrl}/api/extension/bundle`, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${auth.token}`
        }
      });
      if (!resp.ok) {
        if (resp.status === 401) {
          await clearAllLocalState();
        }
        return null;
      }

      const bundle = (await resp.json()) as ExtensionBundle;
      await chrome.storage.local.set({
        [STORAGE_KEYS.BUNDLE]: bundle,
        [STORAGE_KEYS.BUNDLE_FETCHED_AT]: Date.now()
      });

      const lowMemory = await refreshLowMemoryMode(auth);
      if (!lowMemory && bundle.active_job?.job_id && bundle.active_job.pdf_ready) {
        const existingPdf = await getPrefetchedPdf();
        if (!existingPdf || existingPdf.jobId !== bundle.active_job.job_id) {
          await prefetchPdfForJob(auth, bundle.active_job.job_id, bundle.active_job.pdf_url);
        }
      }

      return bundle;
    } catch {
      return null;
    } finally {
      inflightSync = null;
    }
  })();

  return inflightSync;
}

async function clearAllLocalState(): Promise<void> {
  await chrome.storage.local.remove([
    STORAGE_KEYS.AUTH,
    STORAGE_KEYS.BUNDLE,
    STORAGE_KEYS.BUNDLE_FETCHED_AT,
    LOW_MEMORY_STORAGE_KEY
  ]);
  if (chrome.storage.session) {
    await chrome.storage.session.remove(STORAGE_KEYS.PREFETCHED_PDF);
  }
}

function defaultAppBaseUrl(apiBaseUrl: string, provided?: string): string {
  if (provided) return normalizeBaseUrl(provided);
  if (apiBaseUrl === "http://127.0.0.1:8000" || apiBaseUrl === "http://localhost:8000") {
    return "http://127.0.0.1:3000";
  }
  return apiBaseUrl;
}

async function buildStateResponse(triggerSwr: boolean): Promise<ExtensionStateResponse> {
  const auth = await getAuth();
  if (!auth) {
    return {
      connected: false,
      serverMode: null,
      tokenPrefix: null,
      apiBaseUrl: null,
      appBaseUrl: null,
      bundle: null,
      pdfReady: false,
      pdfFilename: null
    };
  }

  const { bundle, fetchedAt } = await getBundleCache();
  const pdf = await getPrefetchedPdf();

  if (triggerSwr && Date.now() - fetchedAt > BUNDLE_TTL_MS) {
    void syncBundle(auth);
  }

  return {
    connected: true,
    serverMode: auth.serverMode,
    tokenPrefix: auth.tokenPrefix,
    apiBaseUrl: auth.apiBaseUrl,
    appBaseUrl: defaultAppBaseUrl(auth.apiBaseUrl, auth.appBaseUrl),
    bundle,
    pdfReady: Boolean(pdf || bundle?.active_job?.pdf_ready),
    pdfFilename: pdf?.filename ?? null
  };
}

async function handleMessage(msg: RuntimeRequest): Promise<unknown> {
  switch (msg.type) {
    case "EXCHANGE_PAIR_CODE": {
      const apiBaseUrl = normalizeBaseUrl(msg.apiBaseUrl);
      const code = msg.code.trim();
      if (!code) return { ok: false, error: "Pairing code is empty" };

      try {
        const resp = await fetch(`${apiBaseUrl}/api/extension/pair/exchange`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code })
        });
        if (!resp.ok) {
          const errText = await resp.text().catch(() => "");
          return { ok: false, error: errText || `Pairing failed (${resp.status})` };
        }
        const data = (await resp.json()) as {
          token: string;
          token_prefix?: string;
          server_mode?: string;
        };
        const auth: StoredAuth = {
          apiBaseUrl,
          appBaseUrl: defaultAppBaseUrl(apiBaseUrl, msg.appBaseUrl),
          token: data.token,
          tokenPrefix: data.token_prefix || data.token.slice(0, 8),
          serverMode: data.server_mode || "web"
        };
        await chrome.storage.local.set({ [STORAGE_KEYS.AUTH]: auth });
        await syncBundle(auth);
        return {
          ok: true,
          serverMode: auth.serverMode,
          tokenPrefix: auth.tokenPrefix
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "Network error" };
      }
    }

    case "REVOKE_LOCAL": {
      await clearAllLocalState();
      return { ok: true };
    }

    case "GET_STATE": {
      return buildStateResponse(true);
    }

    case "SYNC_NOW": {
      const auth = await getAuth();
      if (!auth) return { ok: false, error: "Not connected" };
      const bundle = await syncBundle(auth);
      if (!bundle) return { ok: false, error: "Sync failed" };
      return { ok: true, state: await buildStateResponse(false) };
    }

    case "GET_PREFETCHED_PDF": {
      const auth = await getAuth();
      if (!auth) return { ok: false, error: "Not connected" };
      const { bundle } = await getBundleCache();
      const targetJobId = msg.jobId || bundle?.active_job?.job_id;
      if (!targetJobId) return { ok: false, error: "No active tailored job" };

      let pdf = await getPrefetchedPdf();
      if (!pdf || pdf.jobId !== targetJobId) {
        pdf = await prefetchPdfForJob(auth, targetJobId, bundle?.active_job?.pdf_url);
      }
      if (!pdf) return { ok: false, error: "PDF not available" };
      return { ok: true, filename: pdf.filename, base64: pdf.base64, jobId: pdf.jobId };
    }

    case "SAVE_QA": {
      const auth = await getAuth();
      if (!auth) return { ok: false, error: "Not connected" };
      try {
        const resp = await fetch(`${auth.apiBaseUrl}/api/extension/qa`, {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${auth.token}`
          },
          body: JSON.stringify({
            question: msg.question,
            answer: msg.answer,
            tags: msg.tags ?? []
          })
        });
        if (!resp.ok) {
          let detail = `Failed to save Q&A (${resp.status})`;
          try {
            const errJson = (await resp.json()) as { detail?: string };
            if (errJson?.detail) detail = errJson.detail;
          } catch {
            // ignore parse error
          }
          return { ok: false, error: detail };
        }
        const data = (await resp.json()) as { item?: QaEntry; qa_bank?: QaEntry[] } | QaEntry;
        const saved = "item" in data && data.item ? data.item : (data as QaEntry);
        const { bundle } = await getBundleCache();
        if (bundle) {
          if ("qa_bank" in data && Array.isArray(data.qa_bank)) {
            bundle.qa_bank = data.qa_bank;
          } else if (saved?.normalized_key) {
            const idx = bundle.qa_bank.findIndex((q) => q.normalized_key === saved.normalized_key);
            if (idx >= 0) {
              bundle.qa_bank[idx] = saved;
            } else {
              bundle.qa_bank.push(saved);
            }
          }
          await chrome.storage.local.set({ [STORAGE_KEYS.BUNDLE]: bundle });
        }
        return { ok: true, entry: saved };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "Network error" };
      }
    }

    case "MARK_APPLIED": {
      const auth = await getAuth();
      if (!auth) return { ok: false, error: "Not connected" };
      try {
        const resp = await fetch(`${auth.apiBaseUrl}/api/extension/mark-applied`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${auth.token}`
          },
          body: JSON.stringify({
            job_id: msg.job_id,
            job_url: msg.job_url,
            company: msg.company,
            title: msg.title
          })
        });
        if (!resp.ok) {
          return { ok: false, error: `Mark applied failed (${resp.status})` };
        }
        const data = await resp.json().catch(() => ({}));
        return { ok: true, ...data };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "Network error" };
      }
    }
  }
}

chrome.runtime.onMessage.addListener((message: RuntimeRequest, _sender, sendResponse) => {
  handleMessage(message)
    .then(sendResponse)
    .catch((err) => sendResponse({ ok: false, error: String(err) }));
  return true;
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== "autofill-page") return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id) {
    chrome.tabs.sendMessage(tab.id, { type: "TRIGGER_AUTOFILL" }).catch(() => {});
  }
});

chrome.tabs.onUpdated.addListener(async (_tabId, changeInfo) => {
  if (changeInfo.status !== "complete") return;
  const auth = await getAuth();
  if (!auth) return;
  if (await getLowMemoryMode()) return;
  const { bundle } = await getBundleCache();
  if (bundle?.active_job?.job_id && bundle.active_job.pdf_ready) {
    const pdf = await getPrefetchedPdf();
    if (!pdf || pdf.jobId !== bundle.active_job.job_id) {
      void prefetchPdfForJob(auth, bundle.active_job.job_id);
    }
  }
});
