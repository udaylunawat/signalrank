import {
  applyFillActions,
  attachResumePdf,
  detectSafetyBlocker,
  detectSiteAdapter,
  matchFields,
  scanFormFields,
  type ScannedField,
  type SiteAdapter,
  type UnansweredField
} from "./engine/index";
import type { ExtensionStateResponse, TabCommand } from "./shared/protocol";
import { CopilotPill } from "./ui/pill";

let pill: CopilotPill | null = null;
let cachedState: ExtensionStateResponse | null = null;
let currentAdapter: SiteAdapter | null = null;
let lastFields: ScannedField[] = [];
let isTracked = false;
let scanTimer: number | null = null;

function isSignalRankOwnPage(state?: ExtensionStateResponse | null): boolean {
  if (
    document.documentElement?.hasAttribute("data-signalrank-app") ||
    document.body?.hasAttribute("data-signalrank-app")
  ) {
    return true;
  }
  const host = window.location.hostname.toLowerCase();
  if (host === "signalrank.app" || host.endsWith(".signalrank.app")) {
    return true;
  }
  const origin = window.location.origin;
  if (state?.appBaseUrl && origin === state.appBaseUrl) return true;
  if (state?.apiBaseUrl && origin === state.apiBaseUrl) return true;
  if (host === "localhost" || host === "127.0.0.1") {
    const pathname = window.location.pathname.toLowerCase();
    const isFixture = pathname.includes("/fixtures/") || pathname.endsWith(".html");
    if (!isFixture && document.title.toLowerCase().includes("signalrank")) {
      return true;
    }
  }
  return false;
}

function isApplicationLikePage(adapter: SiteAdapter | null, fields: ScannedField[]): boolean {
  if (adapter && adapter.id !== "generic") return fields.length > 0;
  if (fields.length < 2) return false;
  return fields.some(
    (f) =>
      f.isFileResume ||
      f.kind === "email" ||
      f.normalizedLabel.includes("email") ||
      f.normalizedLabel.includes("phone") ||
      f.normalizedLabel.includes("full name")
  );
}

async function fetchExtensionState(): Promise<ExtensionStateResponse> {
  try {
    const state = (await chrome.runtime.sendMessage({ type: "GET_STATE" })) as ExtensionStateResponse;
    cachedState = state;
    return state;
  } catch {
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
}

async function attachPdfIfAvailable(fields: ScannedField[]): Promise<boolean> {
  const resumeField = fields.find((f) => f.isFileResume && f.element instanceof HTMLInputElement);
  if (!resumeField) return false;
  const input = resumeField.element as HTMLInputElement;
  if (input.files && input.files.length > 0) return false;

  const res = (await chrome.runtime.sendMessage({ type: "GET_PREFETCHED_PDF" })) as {
    ok: boolean;
    filename?: string;
    base64?: string;
  };
  if (!res.ok || !res.base64 || !res.filename) return false;

  const binary = atob(res.base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return attachResumePdf(input, bytes.buffer, res.filename);
}

async function runAutofill(): Promise<void> {
  const state = cachedState ?? (await fetchExtensionState());
  if (isSignalRankOwnPage(state)) {
    if (pill) {
      pill.destroy();
      pill = null;
    }
    return;
  }
  if (!state.connected || !state.bundle) {
    pill?.update({
      adapter: currentAdapter,
      fillableCount: 0,
      unanswered: [],
      blocker: detectSafetyBlocker(document),
      pdfReady: false,
      hasResumeInput: false,
      statusText: "Connect SignalRank in extension popup first"
    });
    return;
  }

  const blocker = detectSafetyBlocker(document);
  if (blocker.blocked) {
    pill?.update({
      adapter: currentAdapter,
      activeJobTitle: state.bundle.active_job?.title,
      fillableCount: 0,
      unanswered: [],
      blocker,
      pdfReady: state.pdfReady,
      hasResumeInput: lastFields.some((f) => f.isFileResume),
      statusText: "Blocked by verification gate"
    });
    return;
  }

  const fields = scanFormFields(document, currentAdapter ?? undefined);
  lastFields = fields;
  const { actions, unanswered, blockedSensitive } = matchFields(fields, state.bundle);
  const report = applyFillActions(actions, unanswered, blockedSensitive, currentAdapter ?? undefined);

  let pdfAttached = false;
  if (state.pdfReady) {
    pdfAttached = await attachPdfIfAvailable(fields);
  }

  const pdfNote = pdfAttached ? " + PDF" : "";
  pill?.update({
    adapter: currentAdapter,
    activeJobTitle: state.bundle.active_job?.title,
    fillableCount: 0,
    unanswered,
    blocker,
    pdfReady: state.pdfReady,
    hasResumeInput: fields.some((f) => f.isFileResume),
    tracked: isTracked,
    statusText: `Filled ${report.filledCount} fields${pdfNote} in ${Math.round(report.elapsedMs)} ms`
  });
}

async function scanAndMount(): Promise<void> {
  if (isSignalRankOwnPage(cachedState)) {
    if (pill) {
      pill.destroy();
      pill = null;
    }
    return;
  }
  currentAdapter = detectSiteAdapter(window.location.href, document);
  const fields = scanFormFields(document, currentAdapter ?? undefined);
  lastFields = fields;

  if (!isApplicationLikePage(currentAdapter, fields)) {
    if (pill) {
      pill.destroy();
      pill = null;
    }
    return;
  }

  const state = await fetchExtensionState();
  if (isSignalRankOwnPage(state)) {
    if (pill) {
      pill.destroy();
      pill = null;
    }
    return;
  }
  const blocker = detectSafetyBlocker(document);
  const hasResumeInput = fields.some((f) => f.isFileResume);

  let fillableCount = 0;
  let unanswered: UnansweredField[] = fields
    .filter((f) => !f.isFileResume && !f.isSensitive && !f.currentValue)
    .map((field) => ({ field, reason: "unknown" }));

  if (state.connected && state.bundle) {
    const matched = matchFields(fields, state.bundle);
    fillableCount = matched.actions.length;
    unanswered = matched.unanswered;
  }

  if (!pill) {
    pill = new CopilotPill({
      onFill: runAutofill,
      onAttachPdf: async () => {
        const ok = await attachPdfIfAvailable(lastFields);
        const latestFields = scanFormFields(document, currentAdapter ?? undefined);
        lastFields = latestFields;
        const stateNow = cachedState ?? (await fetchExtensionState());
        let latestFillable = 0;
        let latestUnanswered: UnansweredField[] = latestFields
          .filter((f) => !f.isFileResume && !f.isSensitive && !f.currentValue)
          .map((field) => ({ field, reason: "unknown" }));
        if (stateNow.connected && stateNow.bundle) {
          const matched = matchFields(latestFields, stateNow.bundle);
          latestFillable = matched.actions.length;
          latestUnanswered = matched.unanswered;
        }
        pill?.update({
          adapter: currentAdapter,
          activeJobTitle: stateNow.bundle?.active_job?.title,
          fillableCount: latestFillable,
          unanswered: latestUnanswered,
          blocker: detectSafetyBlocker(document),
          pdfReady: Boolean(stateNow.pdfReady),
          hasResumeInput: latestFields.some((f) => f.isFileResume),
          tracked: isTracked,
          statusText: ok ? "Attached tailored PDF" : "No empty resume input or PDF unavailable"
        });
      },
      onSaveQa: async (question, answer) => {
        const res = (await chrome.runtime.sendMessage({
          type: "SAVE_QA",
          question,
          answer
        })) as { ok: boolean; error?: string };
        if (res.ok) {
          await fetchExtensionState();
        }
        return { ok: Boolean(res.ok), error: res.error };
      },
      onMarkApplied: async () => {
        const job = cachedState?.bundle?.active_job;
        const res = (await chrome.runtime.sendMessage({
          type: "MARK_APPLIED",
          job_id: job?.job_id,
          job_url: window.location.href,
          company: job?.company,
          title: job?.title || document.title
        })) as { ok: boolean };
        if (res.ok) isTracked = true;
        return Boolean(res.ok);
      }
    });
  }

  pill.update({
    adapter: currentAdapter,
    activeJobTitle: state.bundle?.active_job?.title,
    fillableCount,
    unanswered,
    blocker,
    pdfReady: state.pdfReady,
    hasResumeInput,
    tracked: isTracked
  });
}

function scheduleScan(): void {
  if (scanTimer !== null) window.clearTimeout(scanTimer);
  scanTimer = window.setTimeout(() => {
    void scanAndMount();
  }, 350);
}

chrome.runtime.onMessage.addListener((msg: TabCommand) => {
  if (msg?.type === "TRIGGER_AUTOFILL") {
    void runAutofill();
  }
});

const observer = new MutationObserver(() => {
  scheduleScan();
});

function hasFormControls(root: Document): boolean {
  return Boolean(
    root.querySelector("form, input:not([type='hidden']), textarea, select"),
  );
}

function shouldObservePage(): boolean {
  if (isSignalRankOwnPage(cachedState)) return false;
  const adapter = detectSiteAdapter(window.location.href, document);
  if (adapter && adapter.id !== "generic") return true;
  return hasFormControls(document);
}

if (document.body && shouldObservePage()) {
  observer.observe(document.body, { childList: true, subtree: true });
}
if (shouldObservePage()) {
  void scanAndMount();
}
