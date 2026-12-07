import type { SafetyBlocker, ScannedField, SiteAdapter, UnansweredField } from "../engine/types";

export interface PillCallbacks {
  onFill: () => Promise<void>;
  onAttachPdf: () => Promise<void>;
  onSaveQa: (question: string, answer: string) => Promise<{ ok: boolean; error?: string }>;
  onMarkApplied: () => Promise<boolean>;
}

export interface PillState {
  adapter: SiteAdapter | null;
  activeJobTitle?: string;
  fillableCount: number;
  unanswered: UnansweredField[];
  blocker: SafetyBlocker;
  pdfReady: boolean;
  hasResumeInput: boolean;
  statusText?: string;
  tracked?: boolean;
}

const HOST_ATTR = "data-signalrank-copilot";

const PILL_CSS = `
:host {
  all: initial;
  position: fixed;
  bottom: 20px;
  right: 20px;
  z-index: 2147483647;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  color-scheme: light dark;
}
.card {
  width: 296px;
  background: #ffffff;
  color: #111827;
  border: 1px solid #e5e7eb;
  border-radius: 12px;
  box-shadow: 0 10px 25px rgba(0, 0, 0, 0.14);
  overflow: hidden;
  font-size: 12.5px;
}
@media (prefers-color-scheme: dark) {
  .card {
    background: #111827;
    color: #f9fafb;
    border-color: #374151;
    box-shadow: 0 10px 28px rgba(0, 0, 0, 0.45);
  }
}
.head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 9px 12px;
  background: #4f46e5;
  color: #ffffff;
  cursor: grab;
  user-select: none;
}
.head:active { cursor: grabbing; }
.title { font-weight: 600; font-size: 12.5px; display: flex; align-items: center; gap: 6px; }
.badge {
  font-size: 10.5px;
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(255,255,255,0.2);
}
.collapse-btn {
  background: transparent;
  border: none;
  color: #ffffff;
  cursor: pointer;
  font-size: 14px;
  line-height: 1;
  padding: 2px 4px;
}
.body { padding: 10px 12px; display: flex; flex-direction: column; gap: 8px; }
.hidden { display: none !important; }
.job-tag {
  font-size: 11px;
  color: #4f46e5;
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
@media (prefers-color-scheme: dark) { .job-tag { color: #a5b4fc; } }
.warn {
  background: #fef3c7;
  color: #92400e;
  border: 1px solid #f59e0b;
  border-radius: 7px;
  padding: 7px 9px;
  font-size: 11.5px;
}
.btn {
  width: 100%;
  border: 1px solid #d1d5db;
  border-radius: 7px;
  padding: 7px 10px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  background: #f9fafb;
  color: #111827;
  text-align: center;
}
@media (prefers-color-scheme: dark) {
  .btn { background: #1f2937; color: #f9fafb; border-color: #374151; }
}
.btn-primary { background: #4f46e5; color: #ffffff; border-color: #4f46e5; }
.btn-primary:hover { background: #4338ca; }
.btn:disabled { opacity: 0.55; cursor: not-allowed; }
.row { display: flex; gap: 6px; }
.status { font-size: 11.5px; color: #059669; font-weight: 500; }
@media (prefers-color-scheme: dark) { .status { color: #34d399; } }
.qa-box {
  border-top: 1px solid #e5e7eb;
  padding-top: 8px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
@media (prefers-color-scheme: dark) { .qa-box { border-color: #374151; } }
.qa-q { font-size: 11px; opacity: 0.8; }
`;

export class CopilotPill {
  private host: HTMLElement;
  private shadow: ShadowRoot;
  private callbacks: PillCallbacks;
  private collapsed = false;
  private unansweredIdx = 0;
  private currentState: PillState | null = null;

  private bodyEl!: HTMLDivElement;
  private atsBadgeEl!: HTMLSpanElement;
  private jobTagEl!: HTMLDivElement;
  private warnEl!: HTMLDivElement;
  private fillBtn!: HTMLButtonElement;
  private pdfBtn!: HTMLButtonElement;
  private nextBtn!: HTMLButtonElement;
  private markBtn!: HTMLButtonElement;
  private statusEl!: HTMLDivElement;
  private qaBoxEl!: HTMLDivElement;
  private qaQuestionEl!: HTMLDivElement;
  private saveQaBtn!: HTMLButtonElement;
  private activeUnansweredField: ScannedField | null = null;
  private highlightedEl: HTMLElement | null = null;
  private highlightTimer: number | null = null;

  constructor(callbacks: PillCallbacks) {
    this.callbacks = callbacks;
    const existing = document.querySelector(`[${HOST_ATTR}="1"]`);
    if (existing) existing.remove();

    this.host = document.createElement("div");
    this.host.setAttribute(HOST_ATTR, "1");
    this.shadow = this.host.attachShadow({ mode: "open" });
    this.renderShell();
    document.documentElement.appendChild(this.host);
  }

  private renderShell(): void {
    const style = document.createElement("style");
    style.textContent = PILL_CSS;

    const card = document.createElement("div");
    card.className = "card";
    card.innerHTML = `
      <div class="head" id="drag-head">
        <div class="title">
          <span>SignalRank</span>
          <span class="badge" id="ats-badge">Form</span>
        </div>
        <button class="collapse-btn" id="collapse-btn" title="Collapse">−</button>
      </div>
      <div class="body" id="pill-body">
        <div class="job-tag hidden" id="job-tag"></div>
        <div class="warn hidden" id="warn-box">Verification required — complete manually</div>
        <button class="btn btn-primary" id="fill-btn">Fill fields</button>
        <div class="row">
          <button class="btn hidden" id="pdf-btn">Attach PDF</button>
          <button class="btn hidden" id="next-btn">Next (0)</button>
        </div>
        <div class="qa-box hidden" id="qa-box">
          <div class="qa-q" id="qa-q"></div>
          <button class="btn" id="save-qa-btn">Save answer to Q&amp;A bank</button>
        </div>
        <button class="btn" id="mark-btn">Mark Applied</button>
        <div class="status hidden" id="status-text"></div>
      </div>
    `;

    this.shadow.append(style, card);

    this.bodyEl = this.shadow.getElementById("pill-body") as HTMLDivElement;
    this.atsBadgeEl = this.shadow.getElementById("ats-badge") as HTMLSpanElement;
    this.jobTagEl = this.shadow.getElementById("job-tag") as HTMLDivElement;
    this.warnEl = this.shadow.getElementById("warn-box") as HTMLDivElement;
    this.fillBtn = this.shadow.getElementById("fill-btn") as HTMLButtonElement;
    this.pdfBtn = this.shadow.getElementById("pdf-btn") as HTMLButtonElement;
    this.nextBtn = this.shadow.getElementById("next-btn") as HTMLButtonElement;
    this.markBtn = this.shadow.getElementById("mark-btn") as HTMLButtonElement;
    this.statusEl = this.shadow.getElementById("status-text") as HTMLDivElement;
    this.qaBoxEl = this.shadow.getElementById("qa-box") as HTMLDivElement;
    this.qaQuestionEl = this.shadow.getElementById("qa-q") as HTMLDivElement;
    this.saveQaBtn = this.shadow.getElementById("save-qa-btn") as HTMLButtonElement;

    const collapseBtn = this.shadow.getElementById("collapse-btn") as HTMLButtonElement;
    collapseBtn.addEventListener("click", () => {
      this.collapsed = !this.collapsed;
      this.bodyEl.classList.toggle("hidden", this.collapsed);
      collapseBtn.textContent = this.collapsed ? "+" : "−";
    });

    this.fillBtn.addEventListener("click", () => void this.callbacks.onFill());
    this.pdfBtn.addEventListener("click", () => void this.callbacks.onAttachPdf());
    this.nextBtn.addEventListener("click", () => this.focusNextUnanswered());
    this.saveQaBtn.addEventListener("click", () => void this.handleSaveQa());
    this.markBtn.addEventListener("click", () => void this.handleMarkApplied());

    this.enableDrag(this.shadow.getElementById("drag-head") as HTMLElement);
  }

  private enableDrag(handle: HTMLElement): void {
    let startX = 0;
    let startY = 0;
    let origRight = 20;
    let origBottom = 20;

    const onMove = (e: MouseEvent) => {
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      this.host.style.right = `${Math.max(8, origRight - dx)}px`;
      this.host.style.bottom = `${Math.max(8, origBottom - dy)}px`;
    };

    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };

    handle.addEventListener("mousedown", (e: MouseEvent) => {
      if ((e.target as HTMLElement).tagName === "BUTTON") return;
      startX = e.clientX;
      startY = e.clientY;
      origRight = parseInt(this.host.style.right || "20", 10) || 20;
      origBottom = parseInt(this.host.style.bottom || "20", 10) || 20;
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    });
  }

  public update(state: PillState): void {
    this.currentState = state;
    if (state.adapter) {
      this.atsBadgeEl.textContent = state.adapter.manualConfirmPortal
        ? `${state.adapter.name} — Manual Confirm`
        : state.adapter.name;
    } else {
      this.atsBadgeEl.textContent = "Application Form";
    }

    if (state.activeJobTitle) {
      this.jobTagEl.textContent = `Tailored: ${state.activeJobTitle}`;
      this.jobTagEl.classList.remove("hidden");
    } else {
      this.jobTagEl.classList.add("hidden");
    }

    if (state.blocker.blocked) {
      this.warnEl.textContent = `Verification required (${state.blocker.reason || "gate"}) — complete manually`;
      this.warnEl.classList.remove("hidden");
      this.fillBtn.disabled = true;
      this.pdfBtn.disabled = true;
    } else {
      this.warnEl.classList.add("hidden");
      this.fillBtn.disabled = false;
      this.pdfBtn.disabled = false;
    }

    this.fillBtn.textContent =
      state.fillableCount > 0 ? `Fill ${state.fillableCount} fields` : "Scan & Fill";

    this.pdfBtn.classList.toggle("hidden", !(state.pdfReady && state.hasResumeInput));

    const nonSensitiveUnanswered = state.unanswered.filter((u) => !u.field.isSensitive);
    if (nonSensitiveUnanswered.length > 0) {
      this.nextBtn.textContent = `Next unanswered (${nonSensitiveUnanswered.length})`;
      this.nextBtn.classList.remove("hidden");
    } else {
      this.nextBtn.classList.add("hidden");
      this.qaBoxEl.classList.add("hidden");
    }

    if (state.tracked) {
      this.markBtn.textContent = "✓ Tracked in SignalRank";
      this.markBtn.disabled = true;
    }

    if (state.statusText) {
      this.statusEl.textContent = state.statusText;
      this.statusEl.classList.remove("hidden");
    } else {
      this.statusEl.classList.add("hidden");
    }
  }

  private focusNextUnanswered(): void {
    if (!this.currentState) return;
    const list = this.currentState.unanswered.filter((u) => !u.field.isSensitive);
    if (list.length === 0) return;

    const item = list[this.unansweredIdx % list.length];
    this.unansweredIdx = (this.unansweredIdx + 1) % list.length;
    this.activeUnansweredField = item.field;

    item.field.element.scrollIntoView({ behavior: "smooth", block: "center" });
    item.field.element.focus();

    if (this.highlightedEl) {
      this.highlightedEl.style.outline = "";
    }
    if (this.highlightTimer !== null) {
      window.clearTimeout(this.highlightTimer);
    }
    this.highlightedEl = item.field.element;
    this.highlightedEl.style.outline = "2px solid #4f46e5";
    this.highlightTimer = window.setTimeout(() => {
      if (this.highlightedEl) {
        this.highlightedEl.style.outline = "";
        this.highlightedEl = null;
      }
    }, 4000);

    this.qaQuestionEl.textContent = `Q: ${item.field.label || item.field.name || "Custom question"}`;
    this.qaBoxEl.classList.remove("hidden");
  }

  private async handleSaveQa(): Promise<void> {
    if (!this.activeUnansweredField || this.activeUnansweredField.isSensitive) return;
    const el = this.activeUnansweredField.element as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
    const answer = (el.value ?? "").trim();
    if (!answer) {
      this.statusEl.textContent = "Type an answer in the field first";
      this.statusEl.classList.remove("hidden");
      return;
    }
    const question = this.activeUnansweredField.label || this.activeUnansweredField.name;
    this.saveQaBtn.disabled = true;
    const res = await this.callbacks.onSaveQa(question, answer);
    this.saveQaBtn.disabled = false;
    if (res.ok) {
      this.qaBoxEl.classList.add("hidden");
      this.statusEl.textContent = "Saved to Q&A bank";
      this.statusEl.classList.remove("hidden");
    } else {
      this.statusEl.textContent = res.error || "Failed to save Q&A";
      this.statusEl.classList.remove("hidden");
    }
  }

  private async handleMarkApplied(): Promise<void> {
    this.markBtn.disabled = true;
    const ok = await this.callbacks.onMarkApplied();
    if (ok) {
      this.markBtn.textContent = "✓ Tracked in SignalRank";
    } else {
      this.markBtn.disabled = false;
    }
  }

  public destroy(): void {
    this.host.remove();
  }
}
