export interface AutofillFacts {
  full_name?: string;
  email?: string;
  phone?: string;
  city?: string;
  country?: string;
  linkedin_url?: string;
  github_url?: string;
  portfolio_url?: string;
  years_of_experience?: string;
  current_company?: string;
  current_title?: string;
  notice_period_days?: string;
  current_ctc?: string;
  expected_ctc?: string;
  work_authorization?: string;
}

export interface QaEntry {
  id: string;
  question: string;
  normalized_key: string;
  answer: string;
  tags?: string[];
  updated_at?: string;
}

export interface ActiveJobContext {
  job_id: string;
  title?: string;
  company?: string;
  job_url?: string;
  template?: string;
  pdf_ready?: boolean;
  pdf_url?: string;
  updated_at?: string;
}

export interface ExtensionBundle {
  autofill_facts: AutofillFacts;
  qa_bank: QaEntry[];
  active_job: ActiveJobContext | null;
  server_mode?: string;
  updated_at?: string;
}

export type FieldKind =
  | "text"
  | "email"
  | "tel"
  | "url"
  | "number"
  | "textarea"
  | "select"
  | "radio_group"
  | "checkbox"
  | "autocomplete"
  | "file";

export interface FieldOption {
  value: string;
  label: string;
  element?: HTMLElement;
}

export interface ScannedField {
  id: string;
  fingerprint: string;
  kind: FieldKind;
  label: string;
  normalizedLabel: string;
  name: string;
  autocomplete: string;
  placeholder: string;
  required: boolean;
  currentValue: string;
  options?: FieldOption[];
  element: HTMLElement;
  isSensitive: boolean;
  isFileResume?: boolean;
}

export interface FillAction {
  field: ScannedField;
  value: string;
  source: "fact" | "qa";
  sourceKey: string;
}

export interface UnansweredField {
  field: ScannedField;
  reason: "unknown" | "missing_fact";
}

export interface FillReport {
  filledCount: number;
  skippedCount: number;
  failedCount: number;
  elapsedMs: number;
  filledFingerprints: string[];
  unanswered: UnansweredField[];
  blockedSensitiveCount: number;
}

export interface SafetyBlocker {
  blocked: boolean;
  reason?: "captcha" | "otp" | "login_wall";
  detail?: string;
}

export interface SiteAdapter {
  id: string;
  name: string;
  manualConfirmPortal: boolean;
  matches: (url: string, doc?: Document) => boolean;
  getFormRoot?: (doc: Document) => ParentNode;
  extraResumeInputSelectors?: string[];
  enhanceLabel?: (el: HTMLElement, baseLabel: string) => string;
  afterFillField?: (el: HTMLElement, value: string) => void;
}
