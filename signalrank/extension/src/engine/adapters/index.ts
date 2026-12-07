import type { SiteAdapter } from "../types.ts";

const greenhouseAdapter: SiteAdapter = {
  id: "greenhouse",
  name: "Greenhouse",
  manualConfirmPortal: false,
  matches: (url, doc) =>
    /(?:boards|job-boards)\.greenhouse\.io/i.test(url) ||
    Boolean(doc?.querySelector("#application_form, #grnhse_app")),
  getFormRoot: (doc) => doc.querySelector("#application_form") ?? doc,
  extraResumeInputSelectors: ['input[type="file"][name*="resume" i]', '#resume_fieldset input[type="file"]'],
};

const leverAdapter: SiteAdapter = {
  id: "lever",
  name: "Lever",
  manualConfirmPortal: false,
  matches: (url, doc) =>
    /jobs\.lever\.co/i.test(url) ||
    Boolean(doc?.querySelector(".application-form, [data-qa='application-form']")),
  getFormRoot: (doc) => doc.querySelector(".application-form") ?? doc,
  extraResumeInputSelectors: ['input[type="file"][name="resume"]', ".application-upload input[type='file']"],
};

const ashbyAdapter: SiteAdapter = {
  id: "ashby",
  name: "Ashby",
  manualConfirmPortal: false,
  matches: (url, doc) =>
    /jobs\.ashbyhq\.com/i.test(url) ||
    Boolean(doc?.querySelector('[id^="_systemfield_"], [class*="ashby-application"]')),
  extraResumeInputSelectors: ['input[type="file"][id*="resume" i]'],
};

const workdayAdapter: SiteAdapter = {
  id: "workday",
  name: "Workday",
  manualConfirmPortal: false,
  matches: (url, doc) =>
    /myworkdayjobs\.com|workday\.com/i.test(url) ||
    Boolean(doc?.querySelector('[data-automation-id="applyManually"], [data-automation-id*="workday"]')),
  extraResumeInputSelectors: ['input[type="file"][data-automation-id="file-upload-input-ref"]'],
};

const indeedAdapter: SiteAdapter = {
  id: "indeed",
  name: "Indeed",
  manualConfirmPortal: false,
  matches: (url) => /(?:^|\.|\/)indeed\.com/i.test(url) || /smartapply\.indeed\.com/i.test(url),
};

const naukriAdapter: SiteAdapter = {
  id: "naukri",
  name: "Naukri",
  manualConfirmPortal: true,
  matches: (url) => /(?:^|\.|\/)naukri\.com/i.test(url),
  extraResumeInputSelectors: ['input[type="file"]#attachCV', 'input[type="file"][id*="resume" i]'],
};

const hiristAdapter: SiteAdapter = {
  id: "hirist",
  name: "Hirist",
  manualConfirmPortal: true,
  matches: (url) => /(?:^|\.|\/)hirist\.(?:tech|com)/i.test(url),
};

const cutshortAdapter: SiteAdapter = {
  id: "cutshort",
  name: "Cutshort",
  manualConfirmPortal: true,
  matches: (url) => /(?:^|\.|\/)cutshort\.io/i.test(url),
};

export const genericAdapter: SiteAdapter = {
  id: "generic",
  name: "Generic ATS",
  manualConfirmPortal: false,
  matches: () => true,
};

export const SITE_ADAPTERS: SiteAdapter[] = [
  greenhouseAdapter,
  leverAdapter,
  ashbyAdapter,
  workdayAdapter,
  indeedAdapter,
  naukriAdapter,
  hiristAdapter,
  cutshortAdapter,
];

export function detectSiteAdapter(url: string, doc?: Document): SiteAdapter {
  for (const adapter of SITE_ADAPTERS) {
    if (adapter.matches(url, doc)) {
      return adapter;
    }
  }
  return genericAdapter;
}
