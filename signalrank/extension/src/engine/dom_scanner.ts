import { isSensitiveQuestion } from "./sensitive.ts";
import type { FieldKind, FieldOption, ScannedField, SiteAdapter } from "./types.ts";

function cleanText(value: unknown): string {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

export function normalizeLabelText(label: string): string {
  return cleanText(label)
    .toLowerCase()
    .replace(/\s*\*+$/, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function fnv1aHash(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function isElementHiddenOrDisabled(el: HTMLElement): boolean {
  if (el.closest("[data-signalrank-copilot]")) return true;
  if (el.hasAttribute("hidden") || el.getAttribute("aria-hidden") === "true") return true;
  if ((el as HTMLInputElement).disabled || el.getAttribute("aria-disabled") === "true") return true;
  if ((el as HTMLInputElement).readOnly || el.getAttribute("aria-readonly") === "true") return true;

  const style = (el as HTMLElement).style;
  if (style && (style.display === "none" || style.visibility === "hidden")) return true;

  return false;
}

function resolveLabel(el: HTMLElement, doc: Document, adapter?: SiteAdapter): string {
  let base = "";

  // 1. <label for="id">
  if (el.id) {
    const escapedId = el.id.replace(/"/g, '\\"');
    const forLabel = doc.querySelector(`label[for="${escapedId}"]`);
    if (forLabel) base = cleanText(forLabel.textContent);
  }

  // 2. Wrapping <label>
  if (!base) {
    const wrapping = el.closest("label");
    if (wrapping) {
      const clone = wrapping.cloneNode(true) as HTMLElement;
      clone.querySelectorAll("input, select, textarea").forEach((n) => n.remove());
      base = cleanText(clone.textContent);
    }
  }

  // 3. aria-labelledby
  if (!base) {
    const labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      base = cleanText(
        labelledBy
          .split(/\s+/)
          .map((id) => doc.getElementById(id)?.textContent ?? "")
          .join(" ")
      );
    }
  }

  // 4. aria-label
  if (!base) {
    base = cleanText(el.getAttribute("aria-label"));
  }

  // 5. Closest fieldset legend or ATS question wrapper
  if (!base) {
    const fieldset = el.closest("fieldset");
    const legend = fieldset?.querySelector("legend");
    if (legend) {
      base = cleanText(legend.textContent);
    } else {
      const wrapper = el.closest(
        ".application-question, [data-qa='question'], .form-group, .field"
      );
      const labelEl = wrapper?.querySelector("label, .label, .question-title");
      if (labelEl) base = cleanText(labelEl.textContent);
    }
  }

  // 6. placeholder / name
  if (!base) {
    base = cleanText(el.getAttribute("placeholder") || el.getAttribute("name"));
  }

  if (adapter?.enhanceLabel) {
    base = adapter.enhanceLabel(el, base);
  }

  return cleanText(base);
}

function getAutocompleteOptions(el: HTMLElement, doc: Document): FieldOption[] {
  const refs = `${el.getAttribute("aria-controls") ?? ""} ${el.getAttribute("aria-owns") ?? ""}`
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  for (const id of refs) {
    const listbox = doc.getElementById(id);
    if (listbox && listbox.getAttribute("role") === "listbox") {
      return Array.from(listbox.querySelectorAll('[role="option"]')).map((opt) => ({
        value: cleanText(opt.getAttribute("data-value") || opt.textContent),
        label: cleanText(opt.textContent),
        element: opt as HTMLElement,
      }));
    }
  }
  return [];
}

function inferKind(el: HTMLElement): FieldKind {
  const tag = el.tagName.toLowerCase();
  if (tag === "textarea") return "textarea";
  if (tag === "select") return "select";
  if (el.getAttribute("role") === "radiogroup") return "radio_group";

  if (
    el.getAttribute("role") === "combobox" ||
    el.hasAttribute("aria-autocomplete") ||
    el.hasAttribute("aria-controls")
  ) {
    return "autocomplete";
  }

  const type = ((el as HTMLInputElement).type || "text").toLowerCase();
  if (type === "email") return "email";
  if (type === "tel") return "tel";
  if (type === "url") return "url";
  if (type === "number") return "number";
  if (type === "checkbox") return "checkbox";
  if (type === "file") return "file";
  if (type === "radio") return "radio_group";

  return "text";
}

export function scanFormFields(doc: Document, adapter?: SiteAdapter): ScannedField[] {
  const root: ParentNode = adapter?.getFormRoot?.(doc) ?? doc;
  const results: ScannedField[] = [];
  const consumedRadios = new Set<HTMLElement>();

  // 1. Scan ARIA radiogroups first
  const ariaGroups = Array.from(root.querySelectorAll('[role="radiogroup"]'));
  for (const groupEl of ariaGroups) {
    const group = groupEl as HTMLElement;
    if (isElementHiddenOrDisabled(group)) continue;

    const radioEls = Array.from(
      group.querySelectorAll('input[type="radio"], [role="radio"]')
    ) as HTMLElement[];
    if (radioEls.length === 0) continue;

    const options: FieldOption[] = [];
    let currentValue = "";
    let required = group.getAttribute("aria-required") === "true";

    for (const r of radioEls) {
      consumedRadios.add(r);
      const optLabel = resolveLabel(r, doc, adapter) || cleanText(r.textContent);
      const optValue = cleanText((r as HTMLInputElement).value || r.getAttribute("data-value") || optLabel);
      options.push({ value: optValue, label: optLabel, element: r });
      if ((r as HTMLInputElement).checked || r.getAttribute("aria-checked") === "true") {
        currentValue = optValue;
      }
      if ((r as HTMLInputElement).required) required = true;
    }

    const label = resolveLabel(group, doc, adapter);
    const normalizedLabel = normalizeLabelText(label);
    const name = cleanText(group.getAttribute("name") || (radioEls[0] as HTMLInputElement).name || "");
    const fingerprint = fnv1aHash(`radio_group|${normalizedLabel}|${name}`);

    results.push({
      id: group.id || `sr_${fingerprint}`,
      fingerprint,
      kind: "radio_group",
      label,
      normalizedLabel,
      name,
      autocomplete: "",
      placeholder: "",
      required,
      currentValue,
      options,
      element: group,
      isSensitive: isSensitiveQuestion(label, "radio_group"),
    });
  }

  // 2. Scan native inputs, selects, textareas
  const controls = Array.from(
    root.querySelectorAll("input, select, textarea")
  ) as HTMLElement[];

  const nativeRadioGroups = new Map<string, HTMLInputElement[]>();

  for (const el of controls) {
    if (consumedRadios.has(el)) continue;
    if (isElementHiddenOrDisabled(el)) continue;

    const tag = el.tagName.toLowerCase();
    const type = ((el as HTMLInputElement).type || "text").toLowerCase();
    if (tag === "input" && ["hidden", "submit", "button", "image", "reset"].includes(type)) {
      continue;
    }

    if (tag === "input" && type === "radio") {
      const radio = el as HTMLInputElement;
      const key = radio.name || `unnamed_${radio.id || results.length}`;
      const list = nativeRadioGroups.get(key) ?? [];
      list.push(radio);
      nativeRadioGroups.set(key, list);
      continue;
    }

    const kind = inferKind(el);
    const label = resolveLabel(el, doc, adapter);
    const normalizedLabel = normalizeLabelText(label);
    const name = cleanText(el.getAttribute("name"));
    const autocomplete = cleanText(el.getAttribute("autocomplete"));
    const placeholder = cleanText(el.getAttribute("placeholder"));
    const required =
      (el as HTMLInputElement).required || el.getAttribute("aria-required") === "true";

    let currentValue = "";
    if (kind === "checkbox") {
      currentValue = (el as HTMLInputElement).checked ? "true" : "";
    } else if (kind !== "file") {
      currentValue = cleanText((el as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement).value);
    }

    let options: FieldOption[] | undefined;
    if (kind === "select") {
      options = Array.from((el as HTMLSelectElement).options).map((opt) => ({
        value: cleanText(opt.value),
        label: cleanText(opt.textContent),
        element: opt,
      }));
    } else if (kind === "autocomplete") {
      options = getAutocompleteOptions(el, doc);
    }

    const matchesExtraResume = Boolean(
      kind === "file" &&
        adapter?.extraResumeInputSelectors?.some((sel) => {
          try {
            return (
              (el as { matches?: (s: string) => boolean }).matches?.(sel) ||
              Array.from(root.querySelectorAll(sel)).includes(el)
            );
          } catch {
            return false;
          }
        })
    );

    const isCoverOrPhoto = /\b(?:cover\s*letter|photo|avatar|headshot|portfolio)\b/i.test(
      `${label} ${name} ${el.id}`
    );

    const isFileResume =
      kind === "file" &&
      !isCoverOrPhoto &&
      (matchesExtraResume ||
        /\b(?:resume|cv|curriculum)\b/i.test(
          `${label} ${name} ${el.id} ${el.getAttribute("accept") ?? ""}`
        ));

    const sensitiveAutocomplete = new Set([
      "bday",
      "current-password",
      "new-password",
      "one-time-code",
    ]);
    const isSensitive =
      type === "password" ||
      sensitiveAutocomplete.has(autocomplete.toLowerCase()) ||
      isSensitiveQuestion(`${label} ${name} ${autocomplete}`, kind);

    const fingerprint = fnv1aHash(`${kind}|${normalizedLabel}|${name}|${autocomplete}`);

    results.push({
      id: el.id || `sr_${fingerprint}`,
      fingerprint,
      kind,
      label,
      normalizedLabel,
      name,
      autocomplete,
      placeholder,
      required,
      currentValue,
      options,
      element: el,
      isSensitive,
      isFileResume: isFileResume || undefined,
    });
  }

  // 3. Emit grouped native radio buttons
  for (const [groupName, radios] of nativeRadioGroups.entries()) {
    const first = radios[0];
    const options: FieldOption[] = radios.map((r) => {
      const optLabel = resolveLabel(r, doc, adapter) || cleanText(r.value);
      return { value: cleanText(r.value || optLabel), label: optLabel, element: r };
    });

    const checked = radios.find((r) => r.checked);
    const fieldset = first.closest("fieldset");
    const legend = fieldset?.querySelector("legend");
    const label = cleanText(legend?.textContent) || cleanText(groupName);
    const normalizedLabel = normalizeLabelText(label);
    const fingerprint = fnv1aHash(`radio_group|${normalizedLabel}|${groupName}`);

    results.push({
      id: first.id || `sr_${fingerprint}`,
      fingerprint,
      kind: "radio_group",
      label,
      normalizedLabel,
      name: groupName,
      autocomplete: "",
      placeholder: "",
      required: radios.some((r) => r.required),
      currentValue: checked ? cleanText(checked.value) : "",
      options,
      element: first,
      isSensitive: isSensitiveQuestion(label, "radio_group"),
    });
  }

  return results;
}
