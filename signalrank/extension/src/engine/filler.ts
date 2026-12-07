import type {
  FieldOption,
  FillAction,
  FillReport,
  ScannedField,
  SiteAdapter,
  UnansweredField,
} from "./types.ts";

function setNativeValue(el: HTMLElement, value: string): void {
  const tag = el.tagName.toLowerCase();
  const win = el.ownerDocument?.defaultView ?? globalThis;
  let proto: object | undefined;

  if (tag === "textarea") {
    proto = (win as unknown as { HTMLTextAreaElement?: { prototype: object } }).HTMLTextAreaElement?.prototype;
  } else if (tag === "select") {
    proto = (win as unknown as { HTMLSelectElement?: { prototype: object } }).HTMLSelectElement?.prototype;
  } else {
    proto = (win as unknown as { HTMLInputElement?: { prototype: object } }).HTMLInputElement?.prototype;
  }

  const descriptor = proto ? Object.getOwnPropertyDescriptor(proto, "value") : undefined;
  if (descriptor?.set) {
    descriptor.set.call(el, value);
  } else {
    (el as HTMLInputElement).value = value;
  }
}

function dispatchFieldEvents(el: HTMLElement): void {
  const EventCtor = el.ownerDocument?.defaultView?.Event ?? Event;
  el.dispatchEvent(new EventCtor("input", { bubbles: true }));
  el.dispatchEvent(new EventCtor("change", { bubbles: true }));
  el.dispatchEvent(new EventCtor("blur", { bubbles: true }));
}

function findBestOption(options: FieldOption[] | undefined, target: string): FieldOption | undefined {
  if (!options || options.length === 0) return undefined;
  const low = target.trim().toLowerCase();
  if (!low) return undefined;

  // 1. Exact value or exact label
  const exact = options.find(
    (o) => o.value.toLowerCase() === low || o.label.toLowerCase() === low
  );
  if (exact) return exact;

  // 2. Yes/No shorthand
  if (/^(?:yes|true|1)$/i.test(low)) {
    const yesOpt = options.find((o) => /^yes\b/i.test(o.label) || /^yes\b/i.test(o.value));
    if (yesOpt) return yesOpt;
  }
  if (/^(?:no|false|0)$/i.test(low)) {
    const noOpt = options.find((o) => /^no\b/i.test(o.label) || /^no\b/i.test(o.value));
    if (noOpt) return noOpt;
  }

  // 3. Case-insensitive partial label match
  return options.find(
    (o) => o.label.toLowerCase().includes(low) || low.includes(o.label.toLowerCase())
  );
}

function fillSingleAction(action: FillAction, adapter?: SiteAdapter): boolean {
  const { field, value } = action;
  if (field.isSensitive) return false;

  const el = field.element;

  if (field.kind === "select") {
    const opt = findBestOption(field.options, value);
    if (!opt) return false;
    setNativeValue(el, opt.value);
    dispatchFieldEvents(el);
    adapter?.afterFillField?.(el, opt.value);
    return true;
  }

  if (field.kind === "radio_group") {
    const opt = findBestOption(field.options, value);
    if (!opt?.element) return false;
    const radioEl = opt.element as HTMLInputElement;
    if (radioEl.tagName.toLowerCase() === "input") {
      radioEl.checked = true;
      dispatchFieldEvents(radioEl);
    } else {
      radioEl.setAttribute("aria-checked", "true");
      radioEl.click?.();
    }
    adapter?.afterFillField?.(el, opt.value);
    return true;
  }

  if (field.kind === "checkbox") {
    const shouldCheck = /^(?:yes|true|1)$/i.test(value.trim());
    const cb = el as HTMLInputElement;
    if (cb.checked !== shouldCheck) {
      cb.checked = shouldCheck;
      dispatchFieldEvents(cb);
    }
    adapter?.afterFillField?.(el, String(shouldCheck));
    return true;
  }

  if (field.kind === "autocomplete") {
    setNativeValue(el, value);
    dispatchFieldEvents(el);
    const opt = findBestOption(field.options, value);
    if (opt?.element) {
      opt.element.click?.();
    }
    adapter?.afterFillField?.(el, value);
    return true;
  }

  // text, email, tel, url, number, textarea
  setNativeValue(el, value);
  dispatchFieldEvents(el);
  adapter?.afterFillField?.(el, value);
  return true;
}

export function applyFillActions(
  actions: FillAction[],
  unanswered: UnansweredField[],
  blockedSensitive: ScannedField[],
  adapter?: SiteAdapter
): FillReport {
  const start = performance.now();
  let filledCount = 0;
  let skippedCount = 0;
  let failedCount = 0;
  const filledFingerprints: string[] = [];

  for (const action of actions) {
    try {
      const ok = fillSingleAction(action, adapter);
      if (ok) {
        filledCount++;
        filledFingerprints.push(action.field.fingerprint);
      } else {
        skippedCount++;
      }
    } catch {
      failedCount++;
    }
  }

  const elapsedMs = Math.round((performance.now() - start) * 100) / 100;

  return {
    filledCount,
    skippedCount,
    failedCount,
    elapsedMs,
    filledFingerprints,
    unanswered,
    blockedSensitiveCount: blockedSensitive.length,
  };
}

export function attachResumePdf(
  input: HTMLInputElement,
  pdfBytes: Uint8Array | ArrayBuffer,
  filename = "resume.pdf"
): boolean {
  const bytes = pdfBytes instanceof Uint8Array ? pdfBytes : new Uint8Array(pdfBytes);
  const FileCtor = input.ownerDocument?.defaultView?.File ?? File;
  const DataTransferCtor = input.ownerDocument?.defaultView?.DataTransfer ?? DataTransfer;
  const EventCtor = input.ownerDocument?.defaultView?.Event ?? Event;

  const file = new FileCtor([bytes as unknown as BlobPart], filename, {
    type: "application/pdf",
  });
  const dt = new DataTransferCtor();
  dt.items.add(file);
  input.files = dt.files;

  input.dispatchEvent(new EventCtor("input", { bubbles: true }));
  input.dispatchEvent(new EventCtor("change", { bubbles: true }));
  return input.files.length === 1;
}
