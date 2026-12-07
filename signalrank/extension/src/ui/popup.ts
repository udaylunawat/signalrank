import { parsePairInput, type ExtensionStateResponse } from "../shared/protocol";

const statusBadge = document.getElementById("status-badge") as HTMLSpanElement;
const settingsLink = document.getElementById("settings-link") as HTMLAnchorElement;
const connectedView = document.getElementById("connected-view") as HTMLElement;
const disconnectedView = document.getElementById("disconnected-view") as HTMLElement;
const serverUrlEl = document.getElementById("server-url") as HTMLSpanElement;
const factsCountEl = document.getElementById("facts-count") as HTMLDivElement;
const qaCountEl = document.getElementById("qa-count") as HTMLDivElement;
const pdfStatusEl = document.getElementById("pdf-status") as HTMLDivElement;
const syncBtn = document.getElementById("sync-btn") as HTMLButtonElement;
const disconnectBtn = document.getElementById("disconnect-btn") as HTMLButtonElement;
const apiUrlInput = document.getElementById("api-url-input") as HTMLInputElement;
const pairCodeInput = document.getElementById("pair-code-input") as HTMLInputElement;
const connectBtn = document.getElementById("connect-btn") as HTMLButtonElement;
const feedbackEl = document.getElementById("feedback") as HTMLParagraphElement;

function showFeedback(msg: string, isError = true): void {
  feedbackEl.textContent = msg;
  feedbackEl.style.color = isError ? "var(--err-text)" : "var(--ok-text)";
  feedbackEl.classList.remove("hidden");
}

function clearFeedback(): void {
  feedbackEl.classList.add("hidden");
  feedbackEl.textContent = "";
}

function renderState(state: ExtensionStateResponse): void {
  if (state.connected) {
    connectedView.classList.remove("hidden");
    disconnectedView.classList.add("hidden");
    const modeLabel = state.serverMode === "desktop" ? "Desktop" : "Web";
    statusBadge.textContent = `Connected (${modeLabel})`;
    statusBadge.className = "badge badge-ok";
    serverUrlEl.textContent = state.apiBaseUrl || "http://127.0.0.1:8000";
    settingsLink.href = `${state.appBaseUrl || "http://127.0.0.1:3000"}/settings`;

    const facts = state.bundle?.autofill_facts ?? {};
    const factCount = Object.values(facts).filter((v) => typeof v === "string" && v.trim().length > 0).length;
    factsCountEl.textContent = String(factCount);
    qaCountEl.textContent = String(state.bundle?.qa_bank?.length ?? 0);

    if (state.pdfReady) {
      pdfStatusEl.textContent = `PDF Ready: ${state.pdfFilename || state.bundle?.active_job?.title || "Tailored Resume.pdf"}`;
    } else {
      pdfStatusEl.textContent = "No active tailored PDF";
    }
  } else {
    connectedView.classList.add("hidden");
    disconnectedView.classList.remove("hidden");
    statusBadge.textContent = "Not paired";
    statusBadge.className = "badge badge-muted";
  }
}

async function refreshState(): Promise<void> {
  const state = (await chrome.runtime.sendMessage({ type: "GET_STATE" })) as ExtensionStateResponse;
  renderState(state);
}

syncBtn.addEventListener("click", async () => {
  clearFeedback();
  syncBtn.disabled = true;
  syncBtn.textContent = "Syncing...";
  const res = (await chrome.runtime.sendMessage({ type: "SYNC_NOW" })) as {
    ok: boolean;
    error?: string;
    state?: ExtensionStateResponse;
  };
  syncBtn.disabled = false;
  syncBtn.textContent = "Sync Now";
  if (res.ok && res.state) {
    renderState(res.state);
    showFeedback("Synced with SignalRank", false);
  } else {
    showFeedback(res.error || "Sync failed");
  }
});

disconnectBtn.addEventListener("click", async () => {
  clearFeedback();
  await chrome.runtime.sendMessage({ type: "REVOKE_LOCAL" });
  await refreshState();
});

connectBtn.addEventListener("click", async () => {
  clearFeedback();
  const rawInput = pairCodeInput.value.trim();
  const fallbackApiUrl = apiUrlInput.value.trim() || "http://127.0.0.1:8000";
  if (!rawInput) {
    showFeedback("Paste a sr-pair:... code first");
    return;
  }
  const { code, apiBaseUrl } = parsePairInput(rawInput, fallbackApiUrl);
  if (!code) {
    showFeedback("Invalid pairing code format");
    return;
  }
  connectBtn.disabled = true;
  connectBtn.textContent = "Connecting...";
  const res = (await chrome.runtime.sendMessage({
    type: "EXCHANGE_PAIR_CODE",
    code,
    apiBaseUrl
  })) as { ok: boolean; error?: string };
  connectBtn.disabled = false;
  connectBtn.textContent = "Connect";
  if (res.ok) {
    pairCodeInput.value = "";
    await refreshState();
    showFeedback("Paired successfully", false);
  } else {
    showFeedback(res.error || "Pairing failed");
  }
});

void refreshState();
