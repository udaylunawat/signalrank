"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { signOut, useSession } from "next-auth/react";
import {
  Check,
  Cpu,
  FileText,
  LoaderCircle,
  LogOut,
  RefreshCw,
  Save,
  Upload,
} from "lucide-react";
import AppShell from "@/components/app-shell";
import DesktopProviderSettings from "@/components/desktop-provider-settings";
import ExtensionSettings from "@/components/extension-settings";
import { useRunState } from "@/components/run-state-provider";
import { Button } from "@/components/ui/button";
import { TagInput } from "@/components/ui/tag-input";
import { ApiError, api } from "@/lib/api";
import { isDesktopMode, syncLowMemoryModeCache } from "@/lib/desktop";
import {
  companyTierLabel,
  friendlyError,
  RESUME_ACCEPT,
  RESUME_ACCEPT_LABEL,
} from "@/lib/ui-constants";
import { cn } from "@/lib/utils";
import type { LowMemoryMode, ProfileConfig, ResumeExtraction } from "@/types";

const COMPANY_TIERS = ["tier_s", "tier_a", "tier_b", "tier_c"] as const;

interface FormSnapshot {
  roles: string[];
  locations: string[];
  preferredCompanies: string[];
  excludedCompanies: string[];
  excludedTitles: string[];
  companyTiers: string[];
  companyFilterMode: "all" | "top_reputed" | "selected_tiers";
  deepSearch: boolean;
  lowMemoryMode: LowMemoryMode;
}

function serializeSnapshot(snapshot: FormSnapshot) {
  return JSON.stringify(snapshot);
}

export default function SettingsPage() {
  const { data: session, update: updateSession } = useSession();
  const reconnectedRef = useRef(false);
  const token = (session as { accessToken?: string })?.accessToken ?? "";
  const userEmail = session?.user?.email ?? "";
  const desktopMode = isDesktopMode();
  const { triggerRun, triggering } = useRunState();

  const [config, setConfig] = useState<ProfileConfig>({});
  const [roles, setRoles] = useState<string[]>([]);
  const [locations, setLocations] = useState<string[]>([]);
  const [preferredCompanies, setPreferredCompanies] = useState<string[]>([]);
  const [excludedCompanies, setExcludedCompanies] = useState<string[]>([]);
  const [excludedTitles, setExcludedTitles] = useState<string[]>([]);
  const [companyTiers, setCompanyTiers] = useState<string[]>([]);
  const [companyFilterMode, setCompanyFilterMode] = useState<
    "all" | "top_reputed" | "selected_tiers"
  >("all");
  const [deepSearch, setDeepSearch] = useState<boolean>(false);
  const [lowMemoryMode, setLowMemoryMode] = useState<LowMemoryMode>("auto");
  const [systemRamGb, setSystemRamGb] = useState<number | null>(null);
  const [initialSerialized, setInitialSerialized] = useState<string>("");

  const [hasResume, setHasResume] = useState(false);
  const [extraction, setExtraction] = useState<ResumeExtraction | null>(null);
  const [pendingResumeFile, setPendingResumeFile] = useState<File | null>(null);
  const [uploadingResume, setUploadingResume] = useState(false);
  const [resumeUpdated, setResumeUpdated] = useState(false);
  const resumeInputRef = useRef<HTMLInputElement>(null);

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!token) return;
    let active = true;
    api.profile
      .get(token)
      .then((response) => {
        if (!active) return;
        const profile = response.profile;
        const nextConfig = profile?.config_overrides ?? {};
        const nextRoles = nextConfig.profile_intent?.roles ?? [];
        const nextLocations =
          nextConfig.location_scoring?.preferred_locations ??
          nextConfig.scraping?.locations ??
          [];
        const nextPreferredCompanies =
          nextConfig.company_preferences?.preferred_companies ?? [];
        const titleExclusions = nextConfig.title_blocklist ?? [];
        const companyExclusions =
          nextConfig.company_preferences?.excluded_companies ?? [];
        const legacyCombined =
          titleExclusions.length > 0 &&
          titleExclusions.join("\u0000") === companyExclusions.join("\u0000");
        const nextExcludedCompanies = legacyCombined ? [] : companyExclusions;
        const nextCompanyTiers = nextConfig.company_preferences?.tiers ?? [];
        const nextCompanyFilterMode =
          nextConfig.company_preferences?.filter_mode ?? "all";
        const nextDeepSearch = profile?.deep_search ?? false;
        const rawLowMemory =
          response.low_memory_mode ?? profile?.low_memory_mode ?? "auto";
        const nextLowMemoryMode: LowMemoryMode =
          rawLowMemory === "on" || rawLowMemory === "off"
            ? rawLowMemory
            : "auto";
        const nextRamGb =
          response.system_ram_gb ?? profile?.system_ram_gb ?? null;
        const nextEffectiveLowMemory =
          response.effective_low_memory_mode ??
          profile?.effective_low_memory_mode ??
          (nextLowMemoryMode === "on" ||
            (nextLowMemoryMode === "auto" &&
              nextRamGb != null &&
              nextRamGb <= 8));

        setConfig(nextConfig);
        setRoles(nextRoles);
        setLocations(nextLocations);
        setPreferredCompanies(nextPreferredCompanies);
        setExcludedCompanies(nextExcludedCompanies);
        setExcludedTitles(titleExclusions);
        setCompanyTiers(nextCompanyTiers);
        setCompanyFilterMode(nextCompanyFilterMode);
        setDeepSearch(nextDeepSearch);
        setLowMemoryMode(nextLowMemoryMode);
        setSystemRamGb(nextRamGb);
        syncLowMemoryModeCache(nextEffectiveLowMemory);
        setHasResume(Boolean(profile?.resume_text || profile?.distilled_text));
        setExtraction(
          (profile as { extracted?: ResumeExtraction } | null)?.extracted ?? null,
        );
        setInitialSerialized(
          serializeSnapshot({
            roles: nextRoles,
            locations: nextLocations,
            preferredCompanies: nextPreferredCompanies,
            excludedCompanies: nextExcludedCompanies,
            excludedTitles: titleExclusions,
            companyTiers: nextCompanyTiers,
            companyFilterMode: nextCompanyFilterMode,
            deepSearch: nextDeepSearch,
            lowMemoryMode: nextLowMemoryMode,
          }),
        );
      })
      .catch(async (loadError) => {
        if (!active) return;
        if (
          loadError instanceof ApiError &&
          loadError.status === 401 &&
          desktopMode &&
          !reconnectedRef.current
        ) {
          reconnectedRef.current = true;
          try {
            const res = await fetch("/api/desktop-session", { method: "POST" });
            if (res.ok) {
              await updateSession();
              window.location.reload();
              return;
            }
          } catch {
            // fall through
          }
        }
        setError(friendlyError(loadError, "preferences").message);
      })
      .finally(() => active && setLoading(false));
    return () => {
      active = false;
    };
  }, [token, desktopMode, updateSession]);

  const currentSerialized = useMemo(
    () =>
      serializeSnapshot({
        roles,
        locations,
        preferredCompanies,
        excludedCompanies,
        excludedTitles,
        companyTiers,
        companyFilterMode,
        deepSearch,
        lowMemoryMode,
      }),
    [
      roles,
      locations,
      preferredCompanies,
      excludedCompanies,
      excludedTitles,
      companyTiers,
      companyFilterMode,
      deepSearch,
      lowMemoryMode,
    ],
  );

  const effectiveLowMemoryPreview =
    lowMemoryMode === "on" ||
    (lowMemoryMode === "auto" && systemRamGb != null && systemRamGb <= 8);

  const isDirty = Boolean(initialSerialized) && currentSerialized !== initialSerialized;

  useEffect(() => {
    if (!isDirty) return;
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [isDirty]);

  function markEdited() {
    if (saved) setSaved(false);
  }

  function discardChanges() {
    if (!initialSerialized) return;
    const parsed = JSON.parse(initialSerialized) as FormSnapshot;
    setRoles(parsed.roles);
    setLocations(parsed.locations);
    setPreferredCompanies(parsed.preferredCompanies);
    setExcludedCompanies(parsed.excludedCompanies);
    setExcludedTitles(parsed.excludedTitles);
    setCompanyTiers(parsed.companyTiers);
    setCompanyFilterMode(parsed.companyFilterMode);
    setDeepSearch(parsed.deepSearch);
    setLowMemoryMode(parsed.lowMemoryMode);
    setSaved(false);
    setError("");
  }

  function handleResumeSelect(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0] ?? null;
    event.target.value = "";
    if (!file) return;
    setPendingResumeFile(file);
    setResumeUpdated(false);
    setError("");
  }

  async function confirmResumeReplace() {
    if (!pendingResumeFile || !token) return;
    setUploadingResume(true);
    setResumeUpdated(false);
    setError("");
    try {
      const response = await api.onboarding.uploadResume(token, pendingResumeFile);
      setHasResume(true);
      setExtraction(response.extracted ?? null);
      setPendingResumeFile(null);
      setResumeUpdated(true);
      await triggerRun();
    } catch (uploadError) {
      setError(friendlyError(uploadError, "resume upload").message);
    } finally {
      setUploadingResume(false);
    }
  }

  function toggleTier(tier: string) {
    markEdited();
    setCompanyFilterMode("selected_tiers");
    setCompanyTiers((current) => {
      const withoutAny = current.filter((item) => item !== "any");
      return withoutAny.includes(tier)
        ? withoutAny.filter((item) => item !== tier)
        : [...withoutAny, tier];
    });
  }

  async function savePreferences(event?: React.FormEvent) {
    event?.preventDefault();
    setSaving(true);
    setSaved(false);
    setError("");
    const profileIntent = {
      ...config.profile_intent,
      roles,
    };
    delete profileIntent.preset;
    const nextTiers =
      companyFilterMode === "all"
        ? ["any"]
        : companyFilterMode === "top_reputed"
          ? ["tier_s", "tier_a"]
          : companyTiers;

    const nextConfig: ProfileConfig = {
      ...config,
      profile_intent: profileIntent,
      scraping: {
        ...config.scraping,
        locations,
      },
      location_scoring: {
        ...config.location_scoring,
        preferred_locations: locations,
        preferred_weight: config.location_scoring?.preferred_weight ?? 1.4,
      },
      company_preferences: {
        ...config.company_preferences,
        filter_mode: companyFilterMode,
        tiers: nextTiers,
        preferred_companies: preferredCompanies,
        excluded_companies: excludedCompanies,
      },
      title_blocklist: excludedTitles,
    };

    try {
      await api.profile.patch(token, {
        target_roles: roles,
        preferred_locations: locations,
        config_overrides: nextConfig,
        deep_search: deepSearch,
        low_memory_mode: lowMemoryMode,
      });
      syncLowMemoryModeCache(effectiveLowMemoryPreview);
      setConfig(nextConfig);
      setInitialSerialized(currentSerialized);
      setSaved(true);
    } catch (saveError) {
      setError(friendlyError(saveError, "preferences").message);
    } finally {
      setSaving(false);
    }
  }

  const displayedTiers =
    companyFilterMode === "top_reputed" ? ["tier_s", "tier_a"] : companyTiers;

  return (
    <AppShell>
      <section>
        <h1 className="text-xl font-semibold tracking-[-0.03em]">Settings</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Manage your resume, ranking preferences, and account.
        </p>
      </section>

      {loading ? (
        <div className="mt-6 space-y-3" role="status" aria-label="Loading preferences">
          {Array.from({ length: 3 }).map((_, index) => (
            <div
              key={index}
              className="h-36 animate-pulse rounded-2xl border border-border/70 bg-card/60"
            />
          ))}
        </div>
      ) : (
        <div className="mt-6 space-y-5 pb-20">
          {/* Desktop AI Provider Settings — outside preferences form (P1-32) */}
          <DesktopProviderSettings token={token} />
          <ExtensionSettings token={token} />

          {/* Prominent Resume Section (P1-3, P1-31) */}
          <section className="surface-panel p-5 sm:p-6">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="flex items-start gap-3">
                <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-primary/10 text-primary">
                  <FileText className="size-5" />
                </span>
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="font-semibold tracking-[-0.02em]">Resume</h2>
                    <span
                      role="status"
                      className={cn(
                        "rounded-full px-2.5 py-0.5 text-xs font-medium",
                        hasResume
                          ? "bg-success-bg text-success-fg"
                          : "bg-warning-bg text-warning-fg",
                      )}
                    >
                      {resumeUpdated
                        ? "Resume updated"
                        : hasResume
                          ? "Resume on file"
                          : "Resume missing"}
                    </span>
                  </div>
                  <p className="mt-1 text-sm text-muted-foreground">
                    Your resume is the primary signal used to score and rank every role. Accepted formats: {RESUME_ACCEPT_LABEL}.
                  </p>
                </div>
              </div>
              <div>
                <input
                  ref={resumeInputRef}
                  type="file"
                  accept={RESUME_ACCEPT}
                  onChange={handleResumeSelect}
                  className="hidden"
                  aria-label="Choose replacement resume"
                />
                <Button
                  type="button"
                  variant="outline"
                  disabled={uploadingResume || !token}
                  onClick={() => resumeInputRef.current?.click()}
                  className="rounded-xl"
                >
                  <Upload className="size-4" data-icon="inline-start" />
                  {hasResume ? "Replace resume" : "Upload resume"}
                </Button>
              </div>
            </div>

            {extraction && (
              <div className="mt-4 rounded-xl border border-border bg-muted/40 p-4 text-sm">
                <p className="font-medium">Extracted from your resume</p>
                <div className="mt-2 space-y-1 text-muted-foreground">
                  {extraction.recent_titles?.length ? (
                    <p>Recent roles: {extraction.recent_titles.join(", ")}</p>
                  ) : null}
                  {extraction.skills?.length ? (
                    <p>Skills: {extraction.skills.slice(0, 12).join(", ")}</p>
                  ) : null}
                  {extraction.years_of_experience ? (
                    <p>Experience: {extraction.years_of_experience} years</p>
                  ) : null}
                </div>
              </div>
            )}

            {pendingResumeFile && (
              <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-warning-border bg-warning-bg p-4 text-sm text-warning-fg">
                <div>
                  <p className="font-medium">
                    Ready to replace with: {pendingResumeFile.name}
                  </p>
                  <p className="mt-0.5 text-xs opacity-90">
                    {Math.max(1, Math.round(pendingResumeFile.size / 1024))} KB · Replacing your resume will re-rank your matches.
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="rounded-xl"
                    onClick={() => setPendingResumeFile(null)}
                    disabled={uploadingResume}
                  >
                    Cancel
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    className="rounded-xl"
                    onClick={() => void confirmResumeReplace()}
                    disabled={uploadingResume}
                  >
                    {uploadingResume ? (
                      <LoaderCircle className="animate-spin" data-icon="inline-start" />
                    ) : (
                      <RefreshCw className="size-3.5" data-icon="inline-start" />
                    )}
                    {uploadingResume ? "Uploading…" : "Replace & re-rank"}
                  </Button>
                </div>
              </div>
            )}
          </section>

          <form onSubmit={savePreferences} className="space-y-5">
            <section className="surface-panel p-5 sm:p-6">
              <h2 className="font-semibold tracking-[-0.02em]">Roles and search intent</h2>
              <p className="mt-1 text-sm text-muted-foreground">
                Include adjacent titles you would seriously consider.
              </p>
              <div className="mt-5 max-w-2xl">
                <TagInput
                  id="roles"
                  label="Target roles"
                  value={roles}
                  onChange={(next) => {
                    markEdited();
                    setRoles(next);
                  }}
                  placeholder="Add a role and press Enter (e.g. QA Engineer)"
                />
              </div>
            </section>

            <section className="surface-panel p-5 sm:p-6">
              <h2 className="font-semibold tracking-[-0.02em]">Location preferences</h2>
              <p className="mt-1 text-sm text-muted-foreground">
                Used for both job discovery and location scoring.
              </p>
              <div className="mt-5 max-w-xl">
                <TagInput
                  id="locations"
                  label="Preferred locations"
                  value={locations}
                  onChange={(next) => {
                    markEdited();
                    setLocations(next);
                  }}
                  placeholder="Add a city, region, or Remote"
                />
              </div>
            </section>

            <section className="surface-panel p-5 sm:p-6">
              <h2 className="font-semibold tracking-[-0.02em]">Companies and exclusions</h2>
              <p className="mt-1 text-sm text-muted-foreground">
                Control which employers appear in your ranked shortlist.
              </p>
              <div
                role="radiogroup"
                aria-label="Company focus mode"
                className="mt-5 flex flex-wrap gap-2"
              >
                {([
                  ["all", "All companies"],
                  ["top_reputed", "Top reputed employers"],
                  ["selected_tiers", "Choose reputation tiers"],
                ] as const).map(([mode, label], index, modes) => (
                  <button
                    key={mode}
                    type="button"
                    role="radio"
                    aria-checked={companyFilterMode === mode}
                    tabIndex={companyFilterMode === mode ? 0 : -1}
                    onClick={() => {
                      markEdited();
                      setCompanyFilterMode(mode);
                    }}
                    onKeyDown={(event) => {
                      if (!["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp"].includes(event.key)) {
                        return;
                      }
                      event.preventDefault();
                      const delta = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : -1;
                      const nextIndex = (index + delta + modes.length) % modes.length;
                      const nextMode = modes[nextIndex][0];
                      markEdited();
                      setCompanyFilterMode(nextMode);
                      const buttons = event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="radio"]');
                      buttons?.[nextIndex]?.focus();
                    }}
                    className={cn(
                      "rounded-xl border px-3 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
                      companyFilterMode === mode
                        ? "border-primary/25 bg-primary/8 text-primary"
                        : "border-border bg-background text-muted-foreground hover:border-primary/20 hover:text-foreground",
                    )}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <fieldset className="mt-5">
                <legend className="text-sm font-medium">
                  {companyFilterMode === "top_reputed"
                    ? "Included reputation tiers (read-only)"
                    : "Eligible reputation tiers"}
                </legend>
                <div className="mt-2 flex flex-wrap gap-2">
                  {COMPANY_TIERS.map((tier) => {
                    const selected = displayedTiers.includes(tier);
                    const readOnly = companyFilterMode !== "selected_tiers";
                    return (
                      <button
                        key={tier}
                        type="button"
                        disabled={readOnly}
                        aria-pressed={selected}
                        onClick={() => toggleTier(tier)}
                        className={cn(
                          "rounded-xl border px-3 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-default disabled:opacity-70",
                          selected
                            ? "border-primary/25 bg-primary/8 text-primary"
                            : "border-border bg-background text-muted-foreground hover:border-primary/20 hover:text-foreground",
                        )}
                      >
                        {selected && <Check className="mr-1 inline size-3.5" />}
                        {companyTierLabel(tier)}
                      </button>
                    );
                  })}
                </div>
              </fieldset>
              <div className="mt-5 grid gap-5 lg:grid-cols-3">
                <TagInput
                  id="preferred-companies"
                  label="Preferred companies"
                  value={preferredCompanies}
                  onChange={(next) => {
                    markEdited();
                    setPreferredCompanies(next);
                  }}
                  placeholder="OpenAI, Anthropic, Google"
                />
                <TagInput
                  id="excluded-companies"
                  label="Excluded companies"
                  value={excludedCompanies}
                  onChange={(next) => {
                    markEdited();
                    setExcludedCompanies(next);
                  }}
                  placeholder="Deloitte, staffing agency"
                />
                <TagInput
                  id="excluded-titles"
                  label="Excluded job titles"
                  value={excludedTitles}
                  onChange={(next) => {
                    markEdited();
                    setExcludedTitles(next);
                  }}
                  placeholder="Titles or work you do not want"
                />
              </div>
            </section>

            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}

            <section className="surface-panel p-5 sm:p-6">
              <div className="mb-4">
                <h2 className="font-semibold tracking-[-0.02em]">Search depth</h2>
                <p className="mt-1 text-sm text-muted-foreground">
                  Choose how far back SignalRank scans job sources when refreshing your feed.
                </p>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <button
                  type="button"
                  onClick={() => setDeepSearch(false)}
                  aria-pressed={!deepSearch}
                  className={`rounded-xl border p-4 text-left transition-colors ${
                    !deepSearch
                      ? "border-primary bg-primary/10 text-foreground"
                      : "border-border bg-background/60 text-muted-foreground hover:border-border/80 hover:text-foreground"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-semibold text-foreground">
                      Standard scan (Last 3 days)
                    </span>
                    <span
                      className={`size-2.5 rounded-full ${
                        !deepSearch ? "bg-primary" : "bg-muted-foreground/30"
                      }`}
                    />
                  </div>
                  <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
                    Fast refresh focused on the newest postings.
                  </p>
                </button>
                <button
                  type="button"
                  onClick={() => setDeepSearch(true)}
                  aria-pressed={deepSearch}
                  className={`rounded-xl border p-4 text-left transition-colors ${
                    deepSearch
                      ? "border-primary bg-primary/10 text-foreground"
                      : "border-border bg-background/60 text-muted-foreground hover:border-border/80 hover:text-foreground"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-semibold text-foreground">
                      Deep search (Last 15 days)
                    </span>
                    <span
                      className={`size-2.5 rounded-full ${
                        deepSearch ? "bg-primary" : "bg-muted-foreground/30"
                      }`}
                    />
                  </div>
                  <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
                    Scans up to 15 days back (360h) across job sources for broader coverage (takes slightly longer).
                  </p>
                </button>
              </div>
            </section>

            <section
              id="performance-memory"
              className="surface-panel p-5 sm:p-6"
            >
              <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h2 className="flex items-center gap-2 font-semibold tracking-[-0.02em]">
                    <Cpu className="size-4 text-primary" aria-hidden="true" />
                    Performance &amp; Low Memory Mode
                  </h2>
                  <p className="mt-1 text-sm text-muted-foreground">
                    {systemRamGb != null
                      ? `Detected RAM: ${systemRamGb.toFixed(1)} GB — automatically enables on laptops with ≤ 8 GB RAM.`
                      : "Automatically enables on laptops with ≤ 8 GB RAM to prevent Chrome tab hoarding and reduce backend RAM."}
                  </p>
                </div>
                <span
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-semibold",
                    effectiveLowMemoryPreview
                      ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:border-emerald-400/30 dark:text-emerald-300"
                      : "border-border bg-muted text-muted-foreground",
                  )}
                >
                  <span
                    className={cn(
                      "size-1.5 rounded-full",
                      effectiveLowMemoryPreview
                        ? "bg-emerald-500"
                        : "bg-muted-foreground",
                    )}
                  />
                  {effectiveLowMemoryPreview
                    ? "Active · Single-tab reuse"
                    : "Standard"}
                </span>
              </div>

              <div
                role="radiogroup"
                aria-label="Low Memory Mode"
                className="grid gap-3 sm:grid-cols-3"
              >
                {(
                  [
                    [
                      "auto",
                      "Auto (≤ 8 GB)",
                      "Automatically turns on for laptops with 8 GB RAM or less.",
                    ],
                    [
                      "on",
                      "On",
                      "Reuses 1 Chrome tab for jobs, trims caches, and unloads ML models when idle.",
                    ],
                    [
                      "off",
                      "Off",
                      "Opens each job in its own tab and keeps full caches warm.",
                    ],
                  ] as const
                ).map(([mode, title, desc]) => {
                  const selected = lowMemoryMode === mode;
                  return (
                    <button
                      key={mode}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      onClick={() => {
                        markEdited();
                        setLowMemoryMode(mode);
                      }}
                      className={cn(
                        "rounded-xl border p-4 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
                        selected
                          ? "border-primary bg-primary/10 text-foreground"
                          : "border-border bg-background/60 text-muted-foreground hover:border-border/80 hover:text-foreground",
                      )}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-sm font-semibold text-foreground">
                          {title}
                        </span>
                        <span
                          className={cn(
                            "size-2.5 rounded-full",
                            selected ? "bg-primary" : "bg-muted-foreground/30",
                          )}
                        />
                      </div>
                      <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
                        {desc}
                      </p>
                    </button>
                  );
                })}
              </div>
            </section>

            <div className="flex flex-wrap items-center justify-end gap-3">
              {saved && (
                <div
                  role="status"
                  className="flex flex-wrap items-center gap-3 text-sm font-medium text-success-fg"
                >
                  <span className="flex items-center gap-1.5">
                    <Check className="size-4" />
                    Saved
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="rounded-xl"
                    disabled={triggering}
                    onClick={() => void triggerRun()}
                  >
                    {triggering ? (
                      <LoaderCircle className="animate-spin" data-icon="inline-start" />
                    ) : (
                      <RefreshCw className="size-3.5" data-icon="inline-start" />
                    )}
                    {triggering ? "Starting…" : "Re-rank now"}
                  </Button>
                </div>
              )}
              <Button
                type="submit"
                size="lg"
                className="h-10 rounded-xl px-5"
                disabled={saving || !token || !isDirty}
              >
                {saving ? (
                  <LoaderCircle className="animate-spin" data-icon="inline-start" />
                ) : (
                  <Save data-icon="inline-start" />
                )}
                {saving ? "Saving…" : "Save preferences"}
              </Button>
            </div>
          </form>

          {/* Account Section (P0-6) */}
          {!desktopMode && (
            <section className="surface-panel p-5 sm:p-6">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div>
                  <h2 className="font-semibold tracking-[-0.02em]">Account</h2>
                  <p className="mt-1 text-sm text-muted-foreground">
                    {userEmail ? `Signed in as ${userEmail}` : "Manage your session"}
                  </p>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  className="rounded-xl"
                  onClick={() => void signOut({ callbackUrl: "/login" })}
                >
                  <LogOut className="size-4" data-icon="inline-start" />
                  Sign out
                </Button>
              </div>
            </section>
          )}

          {/* Sticky unsaved changes bar (P1-4) */}
          {isDirty && (
            <div
              role="region"
              aria-label="Unsaved changes"
              className="sticky bottom-20 z-20 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-border bg-card/95 px-4 py-3 shadow-lg backdrop-blur lg:bottom-4"
            >
              <span className="text-sm font-medium">You have unsaved changes</span>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="rounded-xl"
                  onClick={discardChanges}
                  disabled={saving}
                >
                  Discard
                </Button>
                <Button
                  type="button"
                  size="sm"
                  className="rounded-xl"
                  onClick={() => void savePreferences()}
                  disabled={saving || !token}
                >
                  {saving ? (
                    <LoaderCircle className="animate-spin" data-icon="inline-start" />
                  ) : (
                    <Save className="size-3.5" data-icon="inline-start" />
                  )}
                  {saving ? "Saving…" : "Save"}
                </Button>
              </div>
            </div>
          )}
        </div>
      )}
    </AppShell>
  );
}
