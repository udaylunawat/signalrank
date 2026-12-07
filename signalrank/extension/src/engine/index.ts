export * from "./types.ts";
export { isSensitiveQuestion, detectSafetyBlocker } from "./sensitive.ts";
export { scanFormFields, normalizeLabelText } from "./dom_scanner.ts";
export {
  matchFields,
  normalizeQuestion,
  normalizeUnitValue,
  hasPolarityConflict,
} from "./matcher.ts";
export { applyFillActions, attachResumePdf } from "./filler.ts";
export { detectSiteAdapter, SITE_ADAPTERS, genericAdapter } from "./adapters/index.ts";
