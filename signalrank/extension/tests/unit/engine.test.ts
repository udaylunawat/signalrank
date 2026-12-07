import test from "node:test";
import assert from "node:assert/strict";
import {
  isSensitiveQuestion,
  detectSafetyBlocker,
  scanFormFields,
  matchFields,
  normalizeUnitValue,
  hasPolarityConflict,
  applyFillActions,
  attachResumePdf,
  detectSiteAdapter,
  type ExtensionBundle,
} from "../../src/engine/index.ts";

// Lightweight DOM shim for zero-dependency Node unit testing
class MockEvent {
  type: string;
  bubbles: boolean;
  constructor(type: string, init?: { bubbles?: boolean }) {
    this.type = type;
    this.bubbles = Boolean(init?.bubbles);
  }
}

class MockFile {
  name: string;
  type: string;
  size: number;
  constructor(parts: BlobPart[], name: string, opts?: { type?: string }) {
    this.name = name;
    this.type = opts?.type ?? "";
    this.size = parts.reduce((acc, p) => acc + (p instanceof Uint8Array ? p.byteLength : String(p).length), 0);
  }
}

class MockDataTransfer {
  private _files: MockFile[] = [];
  items = {
    add: (f: MockFile) => {
      this._files.push(f);
    },
  };
  get files() {
    const list = [...this._files] as unknown as FileList & MockFile[];
    return list;
  }
}

class MockElement {
  tagName: string;
  id = "";
  name = "";
  type = "";
  value = "";
  checked = false;
  disabled = false;
  readOnly = false;
  required = false;
  textContent = "";
  style: Record<string, string> = {};
  attributes = new Map<string, string>();
  children: MockElement[] = [];
  parentElement: MockElement | null = null;
  ownerDocument: MockDocument | null = null;
  events: string[] = [];
  options: MockElement[] = [];
  files: unknown = null;

  constructor(tagName: string, doc?: MockDocument) {
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = doc ?? null;
  }

  setAttribute(k: string, v: string) {
    this.attributes.set(k, v);
    if (k === "id") this.id = v;
    if (k === "name") this.name = v;
    if (k === "type") this.type = v;
  }
  getAttribute(k: string): string | null {
    if (k === "id" && this.id) return this.id;
    if (k === "name" && this.name) return this.name;
    if (k === "type" && this.type) return this.type;
    return this.attributes.get(k) ?? null;
  }
  hasAttribute(k: string): boolean {
    return this.attributes.has(k);
  }
  appendChild(child: MockElement) {
    child.parentElement = this;
    child.ownerDocument = this.ownerDocument;
    this.children.push(child);
    return child;
  }
  closest(selector: string): MockElement | null {
    let cur: MockElement | null = this;
    while (cur) {
      if (matchesSimple(cur, selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  querySelector(selector: string): MockElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  querySelectorAll(selector: string): MockElement[] {
    const selectors = selector.split(",").map((s) => s.trim());
    const out: MockElement[] = [];
    const walk = (node: MockElement) => {
      for (const c of node.children) {
        if (selectors.some((s) => matchesSimple(c, s))) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  cloneNode(_deep?: boolean): MockElement {
    const clone = new MockElement(this.tagName, this.ownerDocument ?? undefined);
    clone.textContent = this.textContent;
    return clone;
  }
  remove() {}
  dispatchEvent(ev: MockEvent) {
    this.events.push(ev.type);
    return true;
  }
  click() {
    this.events.push("click");
  }
}

function matchesSimple(el: MockElement, sel: string): boolean {
  if (sel.startsWith("#")) return el.id === sel.slice(1);
  if (sel.startsWith(".")) return (el.getAttribute("class") ?? "").split(/\s+/).includes(sel.slice(1));
  if (sel === '[data-signalrank-copilot]') return el.hasAttribute("data-signalrank-copilot");
  if (sel === '[role="radiogroup"]') return el.getAttribute("role") === "radiogroup";
  if (sel === '[role="radio"]') return el.getAttribute("role") === "radio";
  if (sel === '[role="option"]') return el.getAttribute("role") === "option";
  if (sel === 'input[type="radio"]') return el.tagName === "INPUT" && el.type === "radio";
  if (sel === 'input[type="password"]') return el.tagName === "INPUT" && el.type === "password";
  if (sel === 'input[type="file"][data-automation-id="file-upload-input-ref"]') {
    return (
      el.tagName === "INPUT" &&
      el.type === "file" &&
      el.getAttribute("data-automation-id") === "file-upload-input-ref"
    );
  }
  if (sel === ".cf-turnstile") return (el.getAttribute("class") ?? "").includes("cf-turnstile");
  if (sel.startsWith("label[for=")) {
    const m = /label\[for="([^"]+)"\]/.exec(sel);
    return el.tagName === "LABEL" && el.getAttribute("for") === m?.[1];
  }
  return el.tagName.toLowerCase() === sel.toLowerCase();
}

class MockDocument {
  body: MockElement;
  defaultView = {
    Event: MockEvent,
    File: MockFile,
    DataTransfer: MockDataTransfer,
  };
  constructor() {
    this.body = new MockElement("BODY", this);
  }
  createElement(tag: string) {
    return new MockElement(tag, this);
  }
  getElementById(id: string): MockElement | null {
    return this.body.querySelector(`#${id}`);
  }
  querySelector(sel: string) {
    return this.body.querySelector(sel);
  }
  querySelectorAll(sel: string) {
    return this.body.querySelectorAll(sel);
  }
}

function makeInput(doc: MockDocument, opts: {
  id?: string;
  name?: string;
  type?: string;
  label?: string;
  value?: string;
  disabled?: boolean;
  readOnly?: boolean;
}) {
  if (opts.label && opts.id) {
    const lbl = doc.createElement("label");
    lbl.setAttribute("for", opts.id);
    lbl.textContent = opts.label;
    doc.body.appendChild(lbl);
  }
  const inp = doc.createElement("input");
  if (opts.id) inp.id = opts.id;
  if (opts.name) inp.name = opts.name;
  inp.type = opts.type ?? "text";
  if (opts.value) inp.value = opts.value;
  if (opts.disabled) inp.disabled = true;
  if (opts.readOnly) inp.readOnly = true;
  doc.body.appendChild(inp);
  return inp;
}

const SAMPLE_BUNDLE: ExtensionBundle = {
  autofill_facts: {
    full_name: "Aarav Sharma",
    email: "aarav@example.com",
    phone: "+91 9876543210",
    city: "Bengaluru",
    country: "India",
    linkedin_url: "https://linkedin.com/in/aarav",
    github_url: "https://github.com/aarav",
    portfolio_url: "https://aarav.dev",
    years_of_experience: "5",
    current_company: "Acme Corp",
    current_title: "Senior Engineer",
    notice_period_days: "60",
    current_ctc: "24 LPA",
    expected_ctc: "32 LPA",
    work_authorization: "Yes",
  },
  qa_bank: [
    {
      id: "qa1",
      question: "Are you legally authorized to work in India?",
      normalized_key: "are you legally authorized to work in india",
      answer: "Yes",
    },
  ],
  active_job: null,
};

test("1. Sensitive-field blocking: blocks EEO, gov IDs, auth, and legal consent", () => {
  const sensitiveLabels = [
    "Gender",
    "Race / Ethnicity",
    "Caste",
    "Religion",
    "Disability Status",
    "Veteran Status",
    "Date of Birth",
    "SSN",
    "Aadhaar Number",
    "PAN Card",
    "Password",
    "OTP Verification Code",
    "I agree to the Terms and Privacy Policy",
    "Signature",
  ];
  for (const label of sensitiveLabels) {
    assert.equal(isSensitiveQuestion(label), true, `Expected sensitive: ${label}`);
  }
  assert.equal(isSensitiveQuestion("Full Name"), false);
  assert.equal(isSensitiveQuestion("Years of Experience"), false);
});

test("2. Safety blocker detection: detects Turnstile CAPTCHA and login walls", () => {
  const doc = new MockDocument();
  const cf = doc.createElement("div");
  cf.setAttribute("class", "cf-turnstile");
  doc.body.appendChild(cf);
  const blocker = detectSafetyBlocker(doc as unknown as Document);
  assert.equal(blocker.blocked, true);
  assert.equal(blocker.reason, "captcha");

  const loginDoc = new MockDocument();
  makeInput(loginDoc, { id: "pw", type: "password", label: "Password" });
  const loginBlocker = detectSafetyBlocker(loginDoc as unknown as Document);
  assert.equal(loginBlocker.blocked, true);
  assert.equal(loginBlocker.reason, "login_wall");
});

test("3. Canonical fact matching: name split, CTC LPA/INR, notice period units", () => {
  const doc = new MockDocument();
  makeInput(doc, { id: "fn", label: "First Name" });
  makeInput(doc, { id: "ln", label: "Last Name" });
  makeInput(doc, { id: "ctc_lpa", label: "Current CTC (in LPA)" });
  makeInput(doc, { id: "ectc_inr", label: "Expected Annual Salary (INR)" });
  makeInput(doc, { id: "np_months", label: "Notice Period (in months)" });
  makeInput(doc, { id: "li", label: "LinkedIn Profile" });
  makeInput(doc, { id: "gender", label: "Gender" });

  const fields = scanFormFields(doc as unknown as Document);
  const { actions, blockedSensitive } = matchFields(fields, SAMPLE_BUNDLE);

  assert.equal(blockedSensitive.length, 1);
  assert.equal(blockedSensitive[0].label, "Gender");

  const byId = new Map(actions.map((a) => [a.field.id, a.value]));
  assert.equal(byId.get("fn"), "Aarav");
  assert.equal(byId.get("ln"), "Sharma");
  assert.equal(byId.get("ctc_lpa"), "24");
  assert.equal(byId.get("ectc_inr"), "3200000");
  assert.equal(byId.get("np_months"), "2");
  assert.equal(byId.get("li"), "https://linkedin.com/in/aarav");
  assert.equal(normalizeUnitValue("1800000", "Current CTC in LPA", "ctc"), "18");
});

test("4. Saved Q&A matching + polarity guard", () => {
  assert.equal(
    hasPolarityConflict("Do you require visa sponsorship?", "Are you legally authorized to work in India?"),
    true
  );
  assert.equal(
    hasPolarityConflict("Current CTC", "Expected CTC"),
    true
  );

  const doc = new MockDocument();
  makeInput(doc, { id: "auth", label: "Are you legally authorized to work in India?" });
  makeInput(doc, { id: "spon", label: "Do you require visa sponsorship?" });

  const fields = scanFormFields(doc as unknown as Document);
  const { actions, unanswered } = matchFields(fields, SAMPLE_BUNDLE);

  assert.equal(actions.length, 1);
  assert.equal(actions[0].field.id, "auth");
  assert.equal(actions[0].value, "Yes");
  assert.equal(unanswered.length, 1);
  assert.equal(unanswered[0].field.id, "spon");
});

test("5. DOM scanner: ARIA radiogroup, disabled/readonly skipping, copilot exclusion", () => {
  const doc = new MockDocument();
  makeInput(doc, { id: "dis", label: "Disabled Field", disabled: true });
  makeInput(doc, { id: "ro", label: "Readonly Field", readOnly: true });

  const copilot = doc.createElement("div");
  copilot.setAttribute("data-signalrank-copilot", "true");
  const copilotInp = doc.createElement("input");
  copilotInp.id = "inside_copilot";
  copilot.appendChild(copilotInp);
  doc.body.appendChild(copilot);

  const rg = doc.createElement("div");
  rg.setAttribute("role", "radiogroup");
  rg.setAttribute("aria-label", "Work Authorization");
  const r1 = doc.createElement("input");
  r1.type = "radio";
  r1.value = "Yes";
  r1.setAttribute("aria-label", "Yes");
  const r2 = doc.createElement("input");
  r2.type = "radio";
  r2.value = "No";
  r2.setAttribute("aria-label", "No");
  rg.appendChild(r1);
  rg.appendChild(r2);
  doc.body.appendChild(rg);

  const fields = scanFormFields(doc as unknown as Document);
  assert.equal(fields.length, 1);
  assert.equal(fields[0].kind, "radio_group");
  assert.equal(fields[0].options?.length, 2);
});

test("6. Filler: dispatches input/change/blur and attaches PDF via DataTransfer", () => {
  const doc = new MockDocument();
  const fn = makeInput(doc, { id: "fn", label: "First Name" });
  const fields = scanFormFields(doc as unknown as Document);
  const { actions, unanswered, blockedSensitive } = matchFields(fields, SAMPLE_BUNDLE);

  const report = applyFillActions(actions, unanswered, blockedSensitive);
  assert.equal(report.filledCount, 1);
  assert.equal(fn.value, "Aarav");
  assert.deepEqual(fn.events, ["input", "change", "blur"]);

  const fileInp = makeInput(doc, { id: "cv", type: "file", label: "Resume" });
  const attached = attachResumePdf(
    fileInp as unknown as HTMLInputElement,
    new Uint8Array([37, 80, 68, 70]),
    "aarav_resume.pdf"
  );
  assert.equal(attached, true);
  assert.equal((fileInp.files as MockFile[]).length, 1);
  assert.equal((fileInp.files as MockFile[])[0].name, "aarav_resume.pdf");
});

test("7. ATS adapter detection for all 8 portals + generic", () => {
  assert.equal(detectSiteAdapter("https://boards.greenhouse.io/acme/jobs/1").id, "greenhouse");
  assert.equal(detectSiteAdapter("https://jobs.lever.co/acme/123").id, "lever");
  assert.equal(detectSiteAdapter("https://jobs.ashbyhq.com/acme/123").id, "ashby");
  assert.equal(detectSiteAdapter("https://acme.wd5.myworkdayjobs.com/en-US/jobs").id, "workday");
  assert.equal(detectSiteAdapter("https://apply.indeed.com/indeedapply").id, "indeed");

  const naukri = detectSiteAdapter("https://www.naukri.com/job-listings-123");
  assert.equal(naukri.id, "naukri");
  assert.equal(naukri.manualConfirmPortal, true);

  const hirist = detectSiteAdapter("https://www.hirist.tech/j/123");
  assert.equal(hirist.id, "hirist");
  assert.equal(hirist.manualConfirmPortal, true);

  const cutshort = detectSiteAdapter("https://cutshort.io/job/123");
  assert.equal(cutshort.id, "cutshort");
  assert.equal(cutshort.manualConfirmPortal, true);

  assert.equal(detectSiteAdapter("https://careers.randomcompany.com/apply").id, "generic");
});

test("8. Audit fixes: underscore normalized_key, Workday extraResumeInputSelectors, name/type sensitivity", () => {
  // (a) Backend underscore normalized_key exact-matches spaced field label
  const docA = new MockDocument();
  makeInput(docA, { id: "why", label: "Why do you want to join?" });
  const bundleWithUnderscore: ExtensionBundle = {
    ...SAMPLE_BUNDLE,
    qa_bank: [
      {
        id: "qa_why",
        question: "Why do you want to join?",
        normalized_key: "why_do_you_want_to_join",
        answer: "I love building developer tools.",
      },
    ],
  };
  const fieldsA = scanFormFields(docA as unknown as Document);
  const resA = matchFields(fieldsA, bundleWithUnderscore);
  assert.equal(resA.actions.length, 1);
  assert.equal(resA.actions[0].value, "I love building developer tools.");

  // (b) Workday data-automation-id="file-upload-input-ref" with label "Select file" -> isFileResume: true
  const docB = new MockDocument();
  const wdFile = makeInput(docB, { id: "wd_up", type: "file", label: "Select file" });
  wdFile.setAttribute("data-automation-id", "file-upload-input-ref");
  const wdAdapter = detectSiteAdapter("https://acme.wd5.myworkdayjobs.com/en-US/jobs");
  const fieldsB = scanFormFields(docB as unknown as Document, wdAdapter);
  assert.equal(fieldsB.length, 1);
  assert.equal(fieldsB[0].isFileResume, true);

  // (c) Blank-label input with name="eeo_gender" or type="password" -> isSensitive: true
  const docC = new MockDocument();
  makeInput(docC, { name: "eeo_gender" });
  makeInput(docC, { type: "password" });
  const fieldsC = scanFormFields(docC as unknown as Document);
  assert.equal(fieldsC.length, 2);
  assert.equal(fieldsC[0].isSensitive, true);
  assert.equal(fieldsC[1].isSensitive, true);
});

test("9. Name/CTC/Notice edge cases & overwrite guard", () => {
  // Single-word name, multi-word last name, notice in weeks, overwrite guard
  const doc = new MockDocument();
  makeInput(doc, { id: "fn", label: "First Name" });
  makeInput(doc, { id: "ln", label: "Last Name" });
  makeInput(doc, { id: "np_w", label: "Notice Period (in weeks)" });
  makeInput(doc, { id: "prefilled", label: "Email", value: "user.typed@example.com" });

  const fields = scanFormFields(doc as unknown as Document);
  const { actions } = matchFields(fields, {
    ...SAMPLE_BUNDLE,
    autofill_facts: {
      ...SAMPLE_BUNDLE.autofill_facts,
      full_name: "Priya Devi Sharma",
    },
  });

  const byId = new Map(actions.map((a) => [a.field.id, a.value]));
  assert.equal(byId.get("fn"), "Priya");
  assert.equal(byId.get("ln"), "Devi Sharma");
  assert.equal(byId.get("np_w"), "9");
  // Non-empty user-entered value must NOT be overwritten
  assert.equal(byId.has("prefilled"), false);

  // With overwriteNonEmpty: true, it IS included
  const { actions: overwriteActions } = matchFields(fields, SAMPLE_BUNDLE, {
    overwriteNonEmpty: true,
  });
  assert.equal(overwriteActions.some((a) => a.field.id === "prefilled"), true);
});

test("10. Select, native radio, ARIA radiogroup, and combobox filling", () => {
  const doc = new MockDocument();

  // <select>
  const selLbl = doc.createElement("label");
  selLbl.setAttribute("for", "work_auth_sel");
  selLbl.textContent = "Work Authorization";
  doc.body.appendChild(selLbl);
  const sel = doc.createElement("select");
  sel.id = "work_auth_sel";
  const opt1 = doc.createElement("option");
  opt1.value = "no";
  opt1.textContent = "No";
  const opt2 = doc.createElement("option");
  opt2.value = "yes";
  opt2.textContent = "Yes";
  sel.options = [opt1, opt2];
  doc.body.appendChild(sel);

  // combobox
  const combo = makeInput(doc, { id: "city_combo", label: "City" });
  combo.setAttribute("role", "combobox");

  const fields = scanFormFields(doc as unknown as Document);
  const { actions, unanswered, blockedSensitive } = matchFields(fields, SAMPLE_BUNDLE);
  const report = applyFillActions(actions, unanswered, blockedSensitive);

  assert.equal(report.filledCount, 2);
  assert.equal(sel.value, "yes");
  assert.equal(combo.value, "Bengaluru");
});

test("11. 50-field scan + match + fill benchmark (< 50 ms)", () => {
  const doc = new MockDocument();
  for (let i = 0; i < 50; i++) {
    makeInput(doc, {
      id: `f_${i}`,
      label: i % 2 === 0 ? "Email" : "Full Name",
    });
  }
  const start = performance.now();
  const fields = scanFormFields(doc as unknown as Document);
  const { actions, unanswered, blockedSensitive } = matchFields(fields, SAMPLE_BUNDLE);
  const report = applyFillActions(actions, unanswered, blockedSensitive);
  const totalMs = performance.now() - start;

  assert.equal(fields.length, 50);
  assert.equal(report.filledCount, 50);
  assert.ok(totalMs < 50, `Expected < 50ms, got ${totalMs.toFixed(2)}ms`);
});
