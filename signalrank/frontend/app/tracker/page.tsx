"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import Link from "next/link";
import { useSession } from "next-auth/react";
import {
  ArrowRight,
  BriefcaseBusiness,
  ChevronDown,
  ChevronRight,
  Clock3,
  ExternalLink,
  RotateCcw,
  Search,
  StickyNote,
  Trash2,
  X,
} from "lucide-react";
import AppShell from "@/components/app-shell";
import ApplicationKit from "@/components/application-kit";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ErrorBanner } from "@/components/ui/error-banner";
import { Input } from "@/components/ui/input";
import { useToast } from "@/components/ui/toast";
import { api } from "@/lib/api";
import {
  getEffectiveLowMemoryMode,
  getExternalLinkProps,
  getSafeExternalUrl,
  isDesktopRuntime,
  openExternalUrl,
  subscribeLowMemoryMode,
} from "@/lib/desktop";
import {
  ACTIVE_APPLICATION_STATUSES,
  APPLICATION_STATUSES,
  APPLICATION_STATUS_LABELS,
  CLOSED_APPLICATION_STATUSES,
  formatRelativeTime,
  friendlyError,
  type FriendlyErrorResult,
} from "@/lib/ui-constants";
import type { Application, ApplicationStatus } from "@/types";

type TrackerSort = "applied" | "posted" | "company";
type MobileTab = "all" | ApplicationStatus;

const COLUMN_META: Record<
  ApplicationStatus,
  { dot: string; description: string }
> = {
  interested: { dot: "bg-violet-500", description: "Worth a closer look" },
  applied: { dot: "bg-blue-500", description: "Application sent" },
  phone_screen: { dot: "bg-cyan-500", description: "First conversation" },
  interview: { dot: "bg-amber-500", description: "Active process" },
  offer: { dot: "bg-emerald-500", description: "Decision time" },
  rejected: { dot: "bg-rose-500", description: "Closed by employer" },
  archived: { dot: "bg-slate-400", description: "Archived for reference" },
};

const ACTIVE_COLUMNS = ACTIVE_APPLICATION_STATUSES.map((status) => ({
  status,
  label: APPLICATION_STATUS_LABELS[status],
  ...COLUMN_META[status],
}));

function isClosedStatus(status: ApplicationStatus): boolean {
  return status === "rejected" || status === "archived";
}

function parseTimeMs(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function getCardTimestamp(
  application: Application,
  localUpdatedAt: Record<string, string>,
): { iso: string; labelPrefix: string } | null {
  if (localUpdatedAt[application.id]) {
    return { iso: localUpdatedAt[application.id], labelPrefix: "Updated" };
  }
  if (application.applied_at) {
    return { iso: application.applied_at, labelPrefix: "Applied" };
  }
  if (application.date_posted) {
    return { iso: application.date_posted, labelPrefix: "Posted" };
  }
  return null;
}

interface PendingDelete {
  item: Application;
  index: number;
}

interface ApplicationCardProps {
  application: Application;
  token: string;
  desktopRuntime: boolean;
  isClosed?: boolean;
  isEditingNote: boolean;
  noteDraft: string;
  isSavingNote: boolean;
  localUpdatedAt: Record<string, string>;
  registerCardRef: (el: HTMLElement | null) => void;
  onToggleNote: (application: Application) => void;
  onNoteDraftChange: (value: string) => void;
  onCancelNote: () => void;
  onSaveNote: (id: string) => void;
  onUpdateStatus: (application: Application, status: ApplicationStatus) => void;
  onRemove: (application: Application) => void;
  onOpenExternal: (application: Application, safeUrl: string) => void;
}

function ApplicationCard({
  application,
  token,
  desktopRuntime,
  isClosed = false,
  isEditingNote,
  noteDraft,
  isSavingNote,
  localUpdatedAt,
  registerCardRef,
  onToggleNote,
  onNoteDraftChange,
  onCancelNote,
  onSaveNote,
  onUpdateStatus,
  onRemove,
  onOpenExternal,
}: ApplicationCardProps) {
  const safeUrl = getSafeExternalUrl(application.job_url);
  const timestamp = getCardTimestamp(application, localUpdatedAt);
  const relativeDate = timestamp ? formatRelativeTime(timestamp.iso) : null;
  const hasNotes = Boolean(application.notes?.trim());

  const lowMemoryMode = useSyncExternalStore(
    subscribeLowMemoryMode,
    getEffectiveLowMemoryMode,
    () => false,
  );
  const externalLinkProps = getExternalLinkProps(lowMemoryMode);

  return (
    <article
      ref={registerCardRef}
      tabIndex={-1}
      aria-label={`${application.title} at ${application.company}`}
      className="focus-ring rounded-xl border border-border/75 bg-card p-3 shadow-[0_1px_2px_rgba(20,20,35,0.04)]"
    >
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <h3 className="line-clamp-2 text-sm font-semibold leading-5 text-foreground">
            {application.title}
          </h3>
          <p className="mt-0.5 truncate text-xs text-muted-foreground">
            {application.company}
          </p>
        </div>
        {isClosed && (
          <Badge variant="outline" className="shrink-0 text-xs">
            {APPLICATION_STATUS_LABELS[application.status]}
          </Badge>
        )}
      </div>

      {/* Metadata & visible relative updated date */}
      {(application.source || relativeDate) && (
        <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          {application.source && (
            <span className="capitalize">via {application.source}</span>
          )}
          {application.source && relativeDate && <span aria-hidden="true">·</span>}
          {relativeDate && timestamp && (
            <span className="inline-flex items-center gap-1">
              <Clock3 className="size-3 shrink-0" aria-hidden="true" />
              <time dateTime={timestamp.iso} title={relativeDate.absolute}>
                {timestamp.labelPrefix} {relativeDate.relative}
              </time>
            </span>
          )}
        </div>
      )}

      {/* Notes editor / preview */}
      {isEditingNote ? (
        <div className="mt-2.5 space-y-2">
          <textarea
            aria-label={`Edit notes for ${application.title} at ${application.company}`}
            rows={3}
            value={noteDraft}
            onChange={(event) => onNoteDraftChange(event.target.value)}
            placeholder="Add interview notes, referral contacts, or next steps…"
            className="focus-ring w-full rounded-lg border border-input bg-background px-2.5 py-2 text-xs text-foreground placeholder:text-muted-foreground"
          />
          <div className="flex items-center justify-end gap-2">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={onCancelNote}
              className="h-8 rounded-lg px-3 text-xs"
            >
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={isSavingNote}
              onClick={() => onSaveNote(application.id)}
              className="h-8 rounded-lg px-3 text-xs"
            >
              {isSavingNote ? "Saving…" : "Save"}
            </Button>
          </div>
        </div>
      ) : (
        hasNotes && (
          <p className="mt-2 line-clamp-2 rounded-lg bg-muted/55 px-2.5 py-1.5 text-xs leading-5 text-muted-foreground">
            {application.notes}
          </p>
        )
      )}

      {/* Status selector + Restore shortcut for closed roles */}
      <div className="mt-3 space-y-2">
        <div className="flex items-center gap-2">
          <select
            aria-label={`Status for ${application.title} at ${application.company}`}
            value={application.status}
            onChange={(event) =>
              onUpdateStatus(application, event.target.value as ApplicationStatus)
            }
            className="focus-ring min-h-8 w-full min-w-0 rounded-lg border border-input bg-muted/45 px-2.5 py-1.5 text-xs font-medium leading-normal text-foreground"
          >
            {APPLICATION_STATUSES.map((status) => (
              <option key={status} value={status}>
                {APPLICATION_STATUS_LABELS[status]}
              </option>
            ))}
          </select>
        </div>

        {isClosed && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => onUpdateStatus(application, "interested")}
            className="h-8 w-full rounded-lg text-xs"
          >
            <RotateCcw className="size-3.5" aria-hidden="true" />
            Move back to {APPLICATION_STATUS_LABELS.interested}
          </Button>
        )}

        {/* Action row — >=32px hit targets, separated Remove action */}
        <div className="flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
          <button
            type="button"
            onClick={() => onToggleNote(application)}
            aria-label={`${hasNotes ? "Edit" : "Add"} notes for ${application.title} at ${application.company}`}
            aria-expanded={isEditingNote}
            className={`focus-ring inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors ${
              isEditingNote || hasNotes
                ? "border-primary/30 bg-primary/10 text-primary"
                : "border-border bg-background text-muted-foreground hover:bg-muted hover:text-foreground"
            }`}
          >
            <StickyNote className="size-3.5 shrink-0" aria-hidden="true" />
            <span>Notes</span>
          </button>

          {safeUrl &&
            (desktopRuntime ? (
              <button
                type="button"
                onClick={() => onOpenExternal(application, safeUrl)}
                aria-label={`Open ${application.title} at ${application.company}`}
                title="Open job posting"
                className="focus-ring grid size-8 shrink-0 place-items-center rounded-lg border border-border bg-background text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                <ExternalLink className="size-3.5" aria-hidden="true" />
              </button>
            ) : (
              <a
                href={safeUrl}
                {...externalLinkProps}
                aria-label={`Open ${application.title} at ${application.company} (${lowMemoryMode ? "reuses single tab" : "opens in new tab"})`}
                title={
                  lowMemoryMode
                    ? "Opens in single reusable tab (Low Memory Mode)"
                    : "Open job posting"
                }
                onClick={(event) => {
                  if (
                    lowMemoryMode &&
                    !event.metaKey &&
                    !event.ctrlKey &&
                    !event.shiftKey
                  ) {
                    event.preventDefault();
                    onOpenExternal(application, safeUrl);
                  }
                }}
                className="focus-ring grid size-8 shrink-0 place-items-center rounded-lg border border-border bg-background text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                <ExternalLink className="size-3.5" aria-hidden="true" />
              </a>
            ))}

          {application.job_id && (
            <ApplicationKit
              iconOnly
              token={token}
              className="size-8"
              target={{
                jobId: application.job_id,
                title: application.title,
                company: application.company,
              }}
            />
          )}

          <span
            aria-hidden="true"
            className="ml-auto h-4 w-px bg-border/80"
          />
          <button
            type="button"
            aria-label={`Remove ${application.title} at ${application.company}`}
            title="Remove application"
            onClick={() => onRemove(application)}
            className="focus-ring grid size-8 shrink-0 place-items-center rounded-lg text-muted-foreground transition-colors hover:bg-danger-bg hover:text-danger-fg"
          >
            <Trash2 className="size-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>
    </article>
  );
}

export default function TrackerPage() {
  const { data: session } = useSession();
  const { toast } = useToast();
  const token = (session as { accessToken?: string } | null)?.accessToken ?? "";

  const [applications, setApplications] = useState<Application[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<FriendlyErrorResult | null>(null);
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState("");
  const [savingNoteId, setSavingNoteId] = useState<string | null>(null);
  const [localUpdatedAt, setLocalUpdatedAt] = useState<Record<string, string>>({});

  const [searchQuery, setSearchQuery] = useState("");
  const [sortBy, setSortBy] = useState<TrackerSort>("applied");
  const [mobileTab, setMobileTab] = useState<MobileTab>("all");
  const [collapsedMobileGroups, setCollapsedMobileGroups] = useState<
    Partial<Record<ApplicationStatus, boolean>>
  >({});
  const [closedOpen, setClosedOpen] = useState(false);
  const [desktopRuntime, setDesktopRuntime] = useState(false);
  const [statusAnnouncement, setStatusAnnouncement] = useState("");

  const mountedRef = useRef(true);
  const pendingDeletesRef = useRef<Map<string, PendingDelete>>(new Map());
  const desktopCardRefs = useRef<Map<string, HTMLElement>>(new Map());
  const mobileCardRefs = useRef<Map<string, HTMLElement>>(new Map());
  const closedCardRefs = useRef<Map<string, HTMLElement>>(new Map());
  const desktopHeadingRefs = useRef<Map<string, HTMLElement>>(new Map());
  const mobileHeadingRefs = useRef<Map<string, HTMLElement>>(new Map());
  const closedToggleRef = useRef<HTMLButtonElement | null>(null);
  const emptyStateRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    setDesktopRuntime(isDesktopRuntime());
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const announce = useCallback((message: string) => {
    setStatusAnnouncement("");
    requestAnimationFrame(() => {
      if (mountedRef.current) setStatusAnnouncement(message);
    });
  }, []);

  const loadApplications = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    setError(null);
    try {
      const items = await api.applications.list(token);
      if (!mountedRef.current) return;
      const pendingIds = pendingDeletesRef.current;
      setApplications(items.filter((item) => !pendingIds.has(item.id)));
    } catch (err) {
      if (!mountedRef.current) return;
      setError(friendlyError(err, "Couldn’t load your tracker"));
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    if (!token) return;
    void loadApplications();
  }, [loadApplications, token]);

  const filteredAndSorted = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    const filtered = query
      ? applications.filter((app) => {
          const haystack = [
            app.title,
            app.company,
            app.notes ?? "",
            app.source ?? "",
            APPLICATION_STATUS_LABELS[app.status],
          ]
            .join(" ")
            .toLowerCase();
          return haystack.includes(query);
        })
      : applications;

    return [...filtered].sort((a, b) => {
      if (sortBy === "company") {
        const companyCmp = a.company.localeCompare(b.company);
        return companyCmp !== 0 ? companyCmp : a.title.localeCompare(b.title);
      }
      if (sortBy === "posted") {
        const diff = parseTimeMs(b.date_posted) - parseTimeMs(a.date_posted);
        return diff !== 0 ? diff : a.company.localeCompare(b.company);
      }
      const diff = parseTimeMs(b.applied_at) - parseTimeMs(a.applied_at);
      if (diff !== 0) return diff;
      const postedDiff = parseTimeMs(b.date_posted) - parseTimeMs(a.date_posted);
      return postedDiff !== 0 ? postedDiff : a.company.localeCompare(b.company);
    });
  }, [applications, searchQuery, sortBy]);

  const byStatus = useMemo(() => {
    const grouped: Record<ApplicationStatus, Application[]> = {
      interested: [],
      applied: [],
      phone_screen: [],
      interview: [],
      offer: [],
      rejected: [],
      archived: [],
    };
    filteredAndSorted.forEach((application) => {
      grouped[application.status].push(application);
    });
    return grouped;
  }, [filteredAndSorted]);

  const closedApplications = useMemo(
    () => [
      ...byStatus.rejected,
      ...byStatus.archived,
    ],
    [byStatus.archived, byStatus.rejected],
  );

  const activeTotalCount = useMemo(
    () =>
      ACTIVE_APPLICATION_STATUSES.reduce(
        (sum, status) => sum + byStatus[status].length,
        0,
      ),
    [byStatus],
  );

  const focusVisibleNode = useCallback(
    (candidates: Array<HTMLElement | null | undefined>) => {
      for (const el of candidates) {
        if (el && el.offsetParent !== null) {
          el.focus({ preventScroll: false });
          return true;
        }
      }
      return false;
    },
    [],
  );

  const focusCardOrColumn = useCallback(
    (cardId: string | null, status: ApplicationStatus) => {
      if (cardId) {
        const focused = focusVisibleNode([
          desktopCardRefs.current.get(cardId),
          mobileCardRefs.current.get(cardId),
          closedCardRefs.current.get(cardId),
        ]);
        if (focused) return;
      }
      if (isClosedStatus(status)) {
        if (focusVisibleNode([closedToggleRef.current])) return;
      }
      if (
        focusVisibleNode([
          desktopHeadingRefs.current.get(status),
          mobileHeadingRefs.current.get(status),
          emptyStateRef.current,
        ])
      ) {
        return;
      }
    },
    [focusVisibleNode],
  );

  async function updateStatus(
    application: Application,
    nextStatus: ApplicationStatus,
  ) {
    if (application.status === nextStatus) return;
    const previous = applications;
    const prevStatus = application.status;
    const siblingsInOldColumn = byStatus[prevStatus];
    const currentIndex = siblingsInOldColumn.findIndex((a) => a.id === application.id);
    const nextSiblingId =
      siblingsInOldColumn[currentIndex + 1]?.id ??
      siblingsInOldColumn[currentIndex - 1]?.id ??
      null;

    const nowIso = new Date().toISOString();
    setError(null);
    setApplications((current) =>
      current.map((item) =>
        item.id === application.id
          ? {
              ...item,
              status: nextStatus,
              applied_at:
                nextStatus === "applied" && !item.applied_at
                  ? nowIso
                  : item.applied_at,
            }
          : item,
      ),
    );
    setLocalUpdatedAt((prev) => ({ ...prev, [application.id]: nowIso }));

    if (isClosedStatus(nextStatus)) {
      setClosedOpen(true);
    } else {
      setCollapsedMobileGroups((prev) => ({ ...prev, [nextStatus]: false }));
    }

    const label = APPLICATION_STATUS_LABELS[nextStatus];
    announce(`Moved ${application.title} at ${application.company} to ${label}.`);

    requestAnimationFrame(() => {
      // On desktop board or when target section is visible, focus the moved card.
      // On narrow viewports filtered to a single status tab, focus the next sibling or heading.
      const movedVisible = focusVisibleNode([
        desktopCardRefs.current.get(application.id),
        mobileCardRefs.current.get(application.id),
        closedCardRefs.current.get(application.id),
      ]);
      if (!movedVisible) {
        focusCardOrColumn(nextSiblingId, prevStatus);
      }
    });

    try {
      await api.applications.update(token, application.id, { status: nextStatus });
    } catch (err) {
      setApplications(previous);
      setError(friendlyError(err, "That status change didn’t save"));
    }
  }

  function removeApplication(application: Application) {
    if (pendingDeletesRef.current.has(application.id)) return;
    const sourceColumn = byStatus[application.status];
    const colIndex = sourceColumn.findIndex((a) => a.id === application.id);
    const fallbackCardId =
      sourceColumn[colIndex + 1]?.id ?? sourceColumn[colIndex - 1]?.id ?? null;
    const fullIndex = applications.findIndex((a) => a.id === application.id);

    pendingDeletesRef.current.set(application.id, {
      item: application,
      index: fullIndex >= 0 ? fullIndex : 0,
    });

    setError(null);
    if (editingNoteId === application.id) {
      setEditingNoteId(null);
      setNoteDraft("");
    }
    setApplications((current) =>
      current.filter((item) => item.id !== application.id),
    );

    announce(`Removed ${application.title} at ${application.company}. Undo available.`);

    requestAnimationFrame(() => {
      focusCardOrColumn(fallbackCardId, application.status);
    });

    toast({
      id: `remove-app-${application.id}`,
      title: `Removed ${application.title}`,
      description: `${application.company} · Permanent deletion in 8s`,
      durationMs: 8_000,
      action: {
        label: "Undo",
        onClick: () => {
          const pending = pendingDeletesRef.current.get(application.id);
          if (!pending) return;
          pendingDeletesRef.current.delete(application.id);
          if (!mountedRef.current) return;
          setApplications((current) => {
            if (current.some((a) => a.id === pending.item.id)) return current;
            const next = [...current];
            const insertAt = Math.min(pending.index, next.length);
            next.splice(insertAt, 0, pending.item);
            return next;
          });
          announce(
            `Restored ${pending.item.title} to ${APPLICATION_STATUS_LABELS[pending.item.status]}.`,
          );
          requestAnimationFrame(() => {
            focusCardOrColumn(pending.item.id, pending.item.status);
          });
        },
      },
      onExpire: () => {
        const pending = pendingDeletesRef.current.get(application.id);
        if (!pending) return;
        pendingDeletesRef.current.delete(application.id);
        void api.applications.delete(token, application.id).catch((err) => {
          const parsed = friendlyError(err, "Couldn’t remove that application");
          if (mountedRef.current) {
            setApplications((current) => {
              if (current.some((a) => a.id === pending.item.id)) return current;
              const next = [...current];
              const insertAt = Math.min(pending.index, next.length);
              next.splice(insertAt, 0, pending.item);
              return next;
            });
            setError(parsed);
          }
          toast({
            title: "Couldn’t remove application",
            description: parsed.message,
            tone: "danger",
          });
        });
      },
    });
  }

  function toggleNoteEditor(application: Application) {
    if (editingNoteId === application.id) {
      setEditingNoteId(null);
      setNoteDraft("");
      return;
    }
    setEditingNoteId(application.id);
    setNoteDraft(application.notes ?? "");
  }

  async function saveNote(id: string) {
    const nextNotes = noteDraft.trim() || null;
    const previous = applications;
    const nowIso = new Date().toISOString();
    setSavingNoteId(id);
    setError(null);
    setApplications((current) =>
      current.map((application) =>
        application.id === id ? { ...application, notes: nextNotes } : application,
      ),
    );
    setLocalUpdatedAt((prev) => ({ ...prev, [id]: nowIso }));
    try {
      await api.applications.update(token, id, { notes: nextNotes });
      setEditingNoteId(null);
      setNoteDraft("");
      announce("Notes saved.");
    } catch (err) {
      setApplications(previous);
      setError(friendlyError(err, "Your note didn’t save"));
    } finally {
      setSavingNoteId(null);
    }
  }

  async function handleOpenExternal(
    application: Application,
    safeUrl: string,
  ) {
    setError(null);
    if (token) {
      void api.extension
        .setActiveJob(token, {
          job_id: application.job_id ?? application.id,
          title: application.title,
          company: application.company,
          job_url: safeUrl,
        })
        .catch(() => {});
    }
    try {
      await openExternalUrl(safeUrl, { reuseTab: getEffectiveLowMemoryMode() });
    } catch (openError) {
      setError(
        friendlyError(openError, `Couldn’t open link for ${application.title}`),
      );
    }
  }

  function toggleMobileGroup(status: ApplicationStatus) {
    setCollapsedMobileGroups((prev) => ({
      ...prev,
      [status]: !prev[status],
    }));
  }

  const visibleMobileColumns = useMemo(() => {
    if (mobileTab === "all") return ACTIVE_COLUMNS;
    return ACTIVE_COLUMNS.filter((col) => col.status === mobileTab);
  }, [mobileTab]);

  const hasSearch = searchQuery.trim().length > 0;
  const closedRejectedCount = byStatus.rejected.length;
  const closedArchivedCount = byStatus.archived.length;

  return (
    <AppShell>
      <div className="pb-24 lg:pb-8">
      {/* Visually hidden live region for status moves, removals, restores, and note saves */}
      <p
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
      >
        {statusAnnouncement}
      </p>

      {/* Compact wayfinding header */}
      <section className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-[-0.02em] text-foreground">
            Tracker
          </h1>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {loading
              ? "Loading tracked roles…"
              : `${applications.length} ${applications.length === 1 ? "role" : "roles"} tracked`}
          </p>
        </div>
        <Button
          render={<Link href="/jobs" />}
          nativeButton={false}
          className="h-9 rounded-xl px-4"
        >
          Browse matches
          <ArrowRight data-icon="inline-end" aria-hidden="true" />
        </Button>
      </section>

      {error && (
        <ErrorBanner
          className="mt-4"
          message={error.message}
          detail={error.detail}
          onRetry={() => void loadApplications()}
          retrying={loading}
        />
      )}

      {/* Search & sort toolbar */}
      {!loading && applications.length > 0 && (
        <section
          aria-label="Filter and sort applications"
          className="mt-4 flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="relative flex-1 sm:max-w-sm">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
            <Input
              type="search"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              placeholder="Search roles, companies, or notes…"
              aria-label="Search tracked applications"
              className="h-9 rounded-xl pl-9 pr-9 text-sm"
            />
            {hasSearch && (
              <button
                type="button"
                onClick={() => setSearchQuery("")}
                aria-label="Clear search"
                className="focus-ring absolute right-1 top-1/2 grid size-7 -translate-y-1/2 place-items-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <X className="size-3.5" aria-hidden="true" />
              </button>
            )}
          </div>

          <div className="flex items-center gap-2">
            <label
              htmlFor="tracker-sort"
              className="shrink-0 text-xs font-medium text-muted-foreground"
            >
              Sort by
            </label>
            <select
              id="tracker-sort"
              value={sortBy}
              onChange={(event) => setSortBy(event.target.value as TrackerSort)}
              className="focus-ring min-h-9 rounded-xl border border-input bg-card px-3 py-1.5 text-xs font-medium leading-normal text-foreground"
            >
              <option value="applied">Applied date</option>
              <option value="posted">Date posted</option>
              <option value="company">Company (A–Z)</option>
            </select>
          </div>
        </section>
      )}

      {loading ? (
        /* Layout-matched skeletons: tabbed list below xl, 5 columns on xl+ */
        <div className="mt-5" aria-busy="true" aria-label="Loading applications">
          <div className="space-y-3 xl:hidden">
            <div className="flex gap-2 overflow-hidden">
              {Array.from({ length: 4 }).map((_, index) => (
                <div
                  key={index}
                  className="h-9 w-24 shrink-0 animate-pulse rounded-full bg-card/70 border border-border/60"
                />
              ))}
            </div>
            {Array.from({ length: 3 }).map((_, index) => (
              <div
                key={index}
                className="h-32 animate-pulse rounded-2xl border border-border/70 bg-card/60"
              />
            ))}
          </div>
          <div className="hidden xl:grid xl:grid-cols-5 xl:gap-3">
            {Array.from({ length: 5 }).map((_, index) => (
              <div
                key={index}
                className="h-72 animate-pulse rounded-2xl border border-border/70 bg-card/60"
              />
            ))}
          </div>
        </div>
      ) : applications.length === 0 ? (
        <section
          ref={(el) => {
            emptyStateRef.current = el;
          }}
          tabIndex={-1}
          className="surface-panel mt-6 px-6 py-14 text-center focus-ring"
        >
          <span className="mx-auto grid size-14 place-items-center rounded-2xl bg-secondary text-primary">
            <BriefcaseBusiness className="size-6" aria-hidden="true" />
          </span>
          <h2 className="mt-5 text-lg font-semibold tracking-[-0.02em]">
            Build your shortlist as you browse
          </h2>
          <p className="mx-auto mt-2 max-w-md text-sm leading-6 text-muted-foreground">
            Save a promising match and it will appear here, ready to move from{" "}
            {APPLICATION_STATUS_LABELS.interested} to{" "}
            {APPLICATION_STATUS_LABELS.offer}.
          </p>
          <Button
            render={<Link href="/jobs" />}
            nativeButton={false}
            className="mt-6 rounded-xl"
          >
            Find roles to track
          </Button>
        </section>
      ) : filteredAndSorted.length === 0 ? (
        <section className="surface-panel mt-6 px-6 py-12 text-center">
          <h2 className="text-base font-semibold text-foreground">
            No tracked roles match “{searchQuery.trim()}”
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Try a different title, company name, or note keyword.
          </p>
          <Button
            type="button"
            variant="outline"
            onClick={() => setSearchQuery("")}
            className="mt-4 rounded-xl"
          >
            Clear search
          </Button>
        </section>
      ) : (
        <>
          {/* Responsive below-xl view: status tabs + collapsible grouped list (zero forced horizontal board scroll) */}
          <section aria-label="Application pipeline" className="mt-5 xl:hidden">
            <div
              role="tablist"
              aria-label="Filter by application stage"
              className="flex items-center gap-1.5 overflow-x-auto pb-2"
            >
              <button
                type="button"
                role="tab"
                aria-selected={mobileTab === "all"}
                onClick={() => setMobileTab("all")}
                className={`focus-ring inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-colors ${
                  mobileTab === "all"
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-border bg-card text-foreground hover:bg-muted"
                }`}
              >
                <span>All active</span>
                <span className="tabular-nums opacity-80">{activeTotalCount}</span>
              </button>
              {ACTIVE_COLUMNS.map((column) => {
                const count = byStatus[column.status].length;
                const selected = mobileTab === column.status;
                return (
                  <button
                    key={column.status}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    onClick={() => setMobileTab(column.status)}
                    className={`focus-ring inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-colors ${
                      selected
                        ? "border-primary bg-primary text-primary-foreground"
                        : "border-border bg-card text-foreground hover:bg-muted"
                    }`}
                  >
                    <span
                      className={`size-2 rounded-full ${column.dot}`}
                      aria-hidden="true"
                    />
                    <span>{column.label}</span>
                    <span className="tabular-nums opacity-80">{count}</span>
                  </button>
                );
              })}
            </div>

            <div className="mt-3 space-y-3">
              {visibleMobileColumns.map((column) => {
                const items = byStatus[column.status];
                const defaultCollapsed = mobileTab === "all" && items.length === 0;
                const isCollapsed =
                  mobileTab === "all"
                    ? (collapsedMobileGroups[column.status] ?? defaultCollapsed)
                    : false;

                return (
                  <div
                    key={column.status}
                    className="rounded-2xl bg-muted/40 p-2.5 ring-1 ring-border/70"
                  >
                    {mobileTab === "all" ? (
                      <h2 className="text-sm font-semibold text-foreground">
                        <button
                          type="button"
                          ref={(el) => {
                            if (el) mobileHeadingRefs.current.set(column.status, el);
                            else mobileHeadingRefs.current.delete(column.status);
                          }}
                          aria-expanded={!isCollapsed}
                          onClick={() => toggleMobileGroup(column.status)}
                          className="focus-ring flex min-h-9 w-full items-center gap-2 rounded-xl px-2 py-1.5 text-left hover:bg-muted/70"
                        >
                          {isCollapsed ? (
                            <ChevronRight className="size-4 text-muted-foreground" aria-hidden="true" />
                          ) : (
                            <ChevronDown className="size-4 text-muted-foreground" aria-hidden="true" />
                          )}
                          <span
                            className={`size-2 shrink-0 rounded-full ${column.dot}`}
                            aria-hidden="true"
                          />
                          <span>{column.label}</span>
                          <span className="text-xs font-normal text-muted-foreground">
                            · {column.description}
                          </span>
                          <span className="ml-auto rounded-full bg-background px-2 py-0.5 text-xs font-medium tabular-nums text-muted-foreground">
                            {items.length}
                          </span>
                        </button>
                      </h2>
                    ) : (
                      <div
                        ref={(el) => {
                          if (el) mobileHeadingRefs.current.set(column.status, el);
                          else mobileHeadingRefs.current.delete(column.status);
                        }}
                        tabIndex={-1}
                        className="focus-ring flex items-center gap-2 rounded-xl px-2 py-1.5"
                      >
                        <span
                          className={`size-2 shrink-0 rounded-full ${column.dot}`}
                          aria-hidden="true"
                        />
                        <h2 className="text-sm font-semibold text-foreground">
                          {column.label}
                        </h2>
                        <span className="text-xs text-muted-foreground">
                          · {column.description}
                        </span>
                        <span className="ml-auto text-xs font-medium tabular-nums text-muted-foreground">
                          {items.length}
                        </span>
                      </div>
                    )}

                    {!isCollapsed && (
                      <div className="mt-2 grid gap-2.5 sm:grid-cols-2">
                        {items.map((application) => (
                          <ApplicationCard
                            key={application.id}
                            application={application}
                            token={token}
                            desktopRuntime={desktopRuntime}
                            isEditingNote={editingNoteId === application.id}
                            noteDraft={noteDraft}
                            isSavingNote={savingNoteId === application.id}
                            localUpdatedAt={localUpdatedAt}
                            registerCardRef={(el) => {
                              if (el) mobileCardRefs.current.set(application.id, el);
                              else mobileCardRefs.current.delete(application.id);
                            }}
                            onToggleNote={toggleNoteEditor}
                            onNoteDraftChange={setNoteDraft}
                            onCancelNote={() => {
                              setEditingNoteId(null);
                              setNoteDraft("");
                            }}
                            onSaveNote={(id) => void saveNote(id)}
                            onUpdateStatus={(app, nextStatus) =>
                              void updateStatus(app, nextStatus)
                            }
                            onRemove={removeApplication}
                            onOpenExternal={(app, safeUrl) =>
                              void handleOpenExternal(app, safeUrl)
                            }
                          />
                        ))}
                        {items.length === 0 && (
                          <div className="rounded-xl border border-dashed border-border px-3 py-6 text-center text-xs text-muted-foreground sm:col-span-2">
                            No roles in {column.label} yet
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </section>

          {/* Desktop xl+ 5-column pipeline board */}
          <section
            aria-label="Application pipeline board"
            className="mt-5 hidden xl:grid xl:grid-cols-5 xl:gap-3"
          >
            {ACTIVE_COLUMNS.map((column) => (
              <div
                key={column.status}
                className="flex min-w-0 flex-col rounded-2xl bg-muted/40 p-2 ring-1 ring-border/70"
              >
                <div className="px-2 py-2">
                  <div className="flex items-center gap-2">
                    <span
                      className={`size-2 shrink-0 rounded-full ${column.dot}`}
                      aria-hidden="true"
                    />
                    <h2
                      ref={(el) => {
                        if (el) desktopHeadingRefs.current.set(column.status, el);
                        else desktopHeadingRefs.current.delete(column.status);
                      }}
                      tabIndex={-1}
                      className="focus-ring rounded text-sm font-semibold text-foreground"
                    >
                      {column.label}
                    </h2>
                    <span className="ml-auto text-xs font-medium tabular-nums text-muted-foreground">
                      {byStatus[column.status].length}
                    </span>
                  </div>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {column.description}
                  </p>
                </div>

                <div className="mt-1 space-y-2.5">
                  {byStatus[column.status].map((application) => (
                    <ApplicationCard
                      key={application.id}
                      application={application}
                      token={token}
                      desktopRuntime={desktopRuntime}
                      isEditingNote={editingNoteId === application.id}
                      noteDraft={noteDraft}
                      isSavingNote={savingNoteId === application.id}
                      localUpdatedAt={localUpdatedAt}
                      registerCardRef={(el) => {
                        if (el) desktopCardRefs.current.set(application.id, el);
                        else desktopCardRefs.current.delete(application.id);
                      }}
                      onToggleNote={toggleNoteEditor}
                      onNoteDraftChange={setNoteDraft}
                      onCancelNote={() => {
                        setEditingNoteId(null);
                        setNoteDraft("");
                      }}
                      onSaveNote={(id) => void saveNote(id)}
                      onUpdateStatus={(app, nextStatus) =>
                        void updateStatus(app, nextStatus)
                      }
                      onRemove={removeApplication}
                      onOpenExternal={(app, safeUrl) =>
                        void handleOpenExternal(app, safeUrl)
                      }
                    />
                  ))}
                  {byStatus[column.status].length === 0 && (
                    <div className="rounded-xl border border-dashed border-border px-3 py-8 text-center text-xs text-muted-foreground">
                      No roles here yet
                    </div>
                  )}
                </div>
              </div>
            ))}
          </section>

          {/* Collapsible Closed (Rejected & Archived) section with full interactive cards */}
          {closedApplications.length > 0 && (
            <section
              aria-label="Closed applications"
              className="mt-6 border-t border-border/75 pt-5"
            >
              <h2 className="text-sm font-semibold text-foreground">
                <button
                  ref={closedToggleRef}
                  type="button"
                  aria-expanded={closedOpen}
                  aria-controls="closed-applications-panel"
                  onClick={() => setClosedOpen((prev) => !prev)}
                  className="focus-ring flex min-h-10 w-full items-center justify-between gap-3 rounded-xl border border-border/75 bg-card px-4 py-2.5 text-left transition-colors hover:bg-muted/50"
                >
                  <span className="flex items-center gap-2">
                    {closedOpen ? (
                      <ChevronDown className="size-4 text-muted-foreground" aria-hidden="true" />
                    ) : (
                      <ChevronRight className="size-4 text-muted-foreground" aria-hidden="true" />
                    )}
                    <span>Closed ({closedApplications.length})</span>
                    <span className="text-xs font-normal text-muted-foreground">
                      {[
                        closedRejectedCount > 0 &&
                          `${closedRejectedCount} ${APPLICATION_STATUS_LABELS.rejected.toLowerCase()}`,
                        closedArchivedCount > 0 &&
                          `${closedArchivedCount} ${APPLICATION_STATUS_LABELS.archived.toLowerCase()}`,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  </span>
                  <span className="text-xs font-medium text-link">
                    {closedOpen ? "Hide" : "Show"}
                  </span>
                </button>
              </h2>

              {closedOpen && (
                <div
                  id="closed-applications-panel"
                  className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4"
                >
                  {CLOSED_APPLICATION_STATUSES.flatMap((status) =>
                    byStatus[status].map((application) => (
                      <ApplicationCard
                        key={application.id}
                        application={application}
                        token={token}
                        desktopRuntime={desktopRuntime}
                        isClosed
                        isEditingNote={editingNoteId === application.id}
                        noteDraft={noteDraft}
                        isSavingNote={savingNoteId === application.id}
                        localUpdatedAt={localUpdatedAt}
                        registerCardRef={(el) => {
                          if (el) closedCardRefs.current.set(application.id, el);
                          else closedCardRefs.current.delete(application.id);
                        }}
                        onToggleNote={toggleNoteEditor}
                        onNoteDraftChange={setNoteDraft}
                        onCancelNote={() => {
                          setEditingNoteId(null);
                          setNoteDraft("");
                        }}
                        onSaveNote={(id) => void saveNote(id)}
                        onUpdateStatus={(app, nextStatus) =>
                          void updateStatus(app, nextStatus)
                        }
                        onRemove={removeApplication}
                        onOpenExternal={(app, safeUrl) =>
                          void handleOpenExternal(app, safeUrl)
                        }
                      />
                    )),
                  )}
                </div>
              )}
            </section>
          )}
        </>
      )}
      </div>
    </AppShell>
  );
}
