"use client";

import Link from "next/link";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { usePathname, useRouter } from "next/navigation";
import { signOut, useSession } from "next-auth/react";
import { Popover } from "@base-ui/react/popover";
import {
  AlertTriangle,
  BriefcaseBusiness,
  ChevronDown,
  Cpu,
  LayoutDashboard,
  Loader2,
  LogOut,
  Monitor,
  Moon,
  Radar,
  Settings,
  Sparkles,
  Sun,
  UserCircle2,
} from "lucide-react";
import { api } from "@/lib/api";
import { isDesktopMode } from "@/lib/desktop";
import { formatElapsed } from "@/lib/ui-constants";
import { cn } from "@/lib/utils";
import { useRunState } from "@/components/run-state-provider";
import type { DesktopStatus } from "@/types";

export type ThemePreference = "light" | "dark" | "system";

const THEME_STORAGE_KEY = "signalrank-theme";
const THEME_CHANGE_EVENT = "signalrank-theme-change";

function subscribeTheme(callback: () => void) {
  if (typeof window === "undefined") return () => {};
  const onStorage = (event: StorageEvent) => {
    if (!event.key || event.key === THEME_STORAGE_KEY) callback();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(THEME_CHANGE_EVENT, callback);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(THEME_CHANGE_EVENT, callback);
  };
}

function getServerThemeSnapshot(): ThemePreference {
  return "system";
}

const navigation = [
  { href: "/dashboard", label: "Overview", icon: LayoutDashboard },
  { href: "/jobs", label: "Matches", icon: Radar },
  { href: "/tracker", label: "Tracker", icon: BriefcaseBusiness },
  { href: "/settings", label: "Settings", icon: Settings },
];

function applyThemePreference(pref: ThemePreference) {
  if (typeof window === "undefined") return;
  const prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
  const shouldBeDark = pref === "dark" || (pref === "system" && prefersDark);
  document.documentElement.classList.toggle("dark", shouldBeDark);
}

function readStoredTheme(): ThemePreference {
  if (typeof window === "undefined") return "system";
  try {
    const raw = localStorage.getItem(THEME_STORAGE_KEY);
    if (raw === "light" || raw === "dark" || raw === "system") return raw;
  } catch {
    // Ignore storage errors
  }
  return "system";
}

export function Brand({ compact = false }: { compact?: boolean }) {
  return (
    <Link
      href="/dashboard"
      className="flex items-center gap-2.5 rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
      aria-label="SignalRank home"
    >
      <span className="grid size-9 place-items-center rounded-xl bg-primary text-primary-foreground shadow-[0_8px_20px_rgba(89,73,205,0.22)] dark:bg-white/10 dark:text-white dark:shadow-none dark:ring-1 dark:ring-white/15">
        <Sparkles className="size-4" strokeWidth={2.4} aria-hidden="true" />
      </span>
      {!compact && (
        <span className="text-[15px] font-semibold tracking-[-0.02em] text-foreground">
          SignalRank
        </span>
      )}
    </Link>
  );
}

function ThemeControl({
  preference,
  onChange,
  compact = false,
}: {
  preference: ThemePreference;
  onChange: (next: ThemePreference) => void;
  compact?: boolean;
}) {
  const options: { value: ThemePreference; label: string; icon: typeof Sun }[] = [
    { value: "light", label: "Light", icon: Sun },
    { value: "dark", label: "Dark", icon: Moon },
    { value: "system", label: "System", icon: Monitor },
  ];

  return (
    <div
      role="group"
      aria-label="Color theme"
      className={cn(
        "grid grid-cols-3 gap-1 rounded-xl border border-border bg-muted/60 p-1",
        compact ? "w-full" : "w-full",
      )}
    >
      {options.map(({ value, label, icon: Icon }) => {
        const active = preference === value;
        return (
          <button
            key={value}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(value)}
            className={cn(
              "inline-flex min-h-8 items-center justify-center gap-1 rounded-lg px-2 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background",
              active
                ? "bg-card text-foreground shadow-sm ring-1 ring-border"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <Icon className="size-3.5 shrink-0" aria-hidden="true" />
            <span>{label}</span>
          </button>
        );
      })}
    </div>
  );
}

function RunStatusChip({ compact = false }: { compact?: boolean }) {
  const { isRunActive, phase, elapsedSeconds, pendingResultsUpdate } = useRunState();

  if (!isRunActive && !pendingResultsUpdate) return null;

  let label = "Updated matches ready";
  let toneClasses =
    "border-success-border bg-success-bg text-success-fg";

  if (isRunActive) {
    toneClasses =
      "border-primary/25 bg-primary/10 text-primary dark:border-indigo-400/30 dark:bg-indigo-500/15 dark:text-indigo-200";
    if (phase === "phase1_ready" || phase === "phase2_enriching") {
      label = compact
        ? "Refining…"
        : "Preliminary ranking · refining…";
    } else {
      label =
        elapsedSeconds > 0
          ? `Searching · ${formatElapsed(elapsedSeconds)}`
          : "Searching…";
    }
  }

  return (
    <Link
      href={pendingResultsUpdate && !isRunActive ? "/jobs" : "/dashboard"}
      className={cn(
        "inline-flex items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-xs font-medium transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
        toneClasses,
      )}
    >
      {isRunActive ? (
        <Loader2 className="size-3.5 shrink-0 animate-spin" aria-hidden="true" />
      ) : (
        <Sparkles className="size-3.5 shrink-0" aria-hidden="true" />
      )}
      <span className="truncate">{label}</span>
    </Link>
  );
}

function DesktopHealthChip({ status }: { status: DesktopStatus | null }) {
  if (!status) return null;

  const isDegraded = Boolean(status.degraded);
  const isConnected = status.provider_configured && !isDegraded;
  const label = isDegraded
    ? "AI: limited"
    : isConnected
      ? "AI: connected"
      : "AI: off";
  const detail =
    status.message ||
    (isConnected && status.active_model
      ? `Active model: ${status.active_model}`
      : isDegraded
        ? "AI features are running in limited mode"
        : "Connect an AI key in Settings for richer extraction and tailoring");

  const toneClasses = isDegraded
    ? "border-warning-border bg-warning-bg text-warning-fg"
    : isConnected
      ? "border-success-border bg-success-bg text-success-fg"
      : "border-border bg-muted text-muted-foreground";

  return (
    <Link
      href="/settings"
      title={detail}
      className={cn(
        "inline-flex w-full items-center justify-between gap-2 rounded-xl border px-2.5 py-1.5 text-xs font-medium transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
        toneClasses,
      )}
    >
      <span className="flex min-w-0 items-center gap-1.5">
        {isDegraded ? (
          <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />
        ) : (
          <Cpu className="size-3.5 shrink-0" aria-hidden="true" />
        )}
        <span className="truncate">On this device · {label}</span>
      </span>
    </Link>
  );
}

export default function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const { data: session, status } = useSession();

  const themePreference = useSyncExternalStore(
    subscribeTheme,
    readStoredTheme,
    getServerThemeSnapshot,
  );
  const [desktopStatus, setDesktopStatus] = useState<DesktopStatus | null>(null);
  const [sessionTimedOut, setSessionTimedOut] = useState(false);

  const desktopMode = isDesktopMode();
  const accessToken = (session as { accessToken?: string } | null)?.accessToken;

  useEffect(() => {
    applyThemePreference(themePreference);

    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const onMediaChange = () => {
      if (readStoredTheme() === "system") {
        applyThemePreference("system");
      }
    };
    media.addEventListener("change", onMediaChange);
    return () => media.removeEventListener("change", onMediaChange);
  }, [themePreference]);

  const updateTheme = useCallback((next: ThemePreference) => {
    applyThemePreference(next);
    try {
      localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      // Ignore storage errors
    }
    window.dispatchEvent(new Event(THEME_CHANGE_EVENT));
  }, []);

  useEffect(() => {
    if (status === "unauthenticated") {
      if (desktopMode) router.replace("/desktop-setup");
      else router.replace(`/login?callbackUrl=${encodeURIComponent(pathname)}`);
    }
  }, [desktopMode, pathname, router, status]);

  useEffect(() => {
    if (status === "authenticated" && !accessToken) {
      router.replace(desktopMode ? "/desktop-setup" : "/login");
    }
  }, [accessToken, desktopMode, router, status]);

  useEffect(() => {
    if (status !== "loading") return;
    const timeout = window.setTimeout(() => setSessionTimedOut(true), 15_000);
    return () => {
      window.clearTimeout(timeout);
      setSessionTimedOut(false);
    };
  }, [status]);

  useEffect(() => {
    if (!desktopMode || status !== "authenticated" || !accessToken) return;
    let mounted = true;
    api.desktop
      .status(accessToken)
      .then((res) => {
        if (mounted) setDesktopStatus(res);
      })
      .catch(() => {
        // Non-fatal: chip simply stays hidden if status endpoint is unreachable
      });
    return () => {
      mounted = false;
    };
  }, [accessToken, desktopMode, status]);

  const showSessionTimeout = status === "loading" && sessionTimedOut;

  if (status !== "authenticated" || !accessToken) {
    return (
      <main
        id="main"
        className="grid min-h-screen place-items-center px-4"
        role="status"
        aria-live="polite"
      >
        <div className="text-center">
          <span className="mx-auto grid size-10 animate-pulse place-items-center rounded-xl bg-primary text-primary-foreground">
            <Sparkles className="size-4" aria-hidden="true" />
          </span>
          <p className="mt-3 text-sm text-muted-foreground">
            {showSessionTimeout
              ? desktopMode
                ? "The local session is taking too long to open."
                : "SignalRank is taking too long to open your workspace."
              : status === "loading"
                ? "Opening your workspace…"
                : desktopMode
                  ? "Starting your local session…"
                  : "Taking you to sign in…"}
          </p>
          {showSessionTimeout && (
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="mt-4 rounded-xl bg-primary px-4 py-2 text-sm font-medium text-primary-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
            >
              Retry
            </button>
          )}
        </div>
      </main>
    );
  }

  const accountLabel = desktopMode
    ? "Local workspace"
    : session?.user?.email ?? "Your workspace";

  return (
    <div className="min-h-screen lg:grid lg:grid-cols-[248px_minmax(0,1fr)]">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[130] focus:rounded-xl focus:bg-primary focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:text-primary-foreground focus:shadow-lg focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2 focus:ring-offset-background"
      >
        Skip to content
      </a>

      <aside className="sticky top-0 hidden h-screen border-r border-sidebar-border bg-sidebar px-4 py-5 text-sidebar-foreground backdrop-blur-xl dark:backdrop-blur-none lg:flex lg:flex-col">
        <div className="px-2">
          <Brand />
        </div>

        <nav className="mt-8 space-y-1" aria-label="Primary navigation">
          {navigation.map((item) => {
            const active = pathname === item.href;
            const Icon = item.icon;
            return (
              <Link
                key={item.href}
                href={item.href}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "flex items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
                  active
                    ? "bg-sidebar-accent text-sidebar-accent-foreground ring-1 ring-sidebar-border"
                    : "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-sidebar-foreground",
                )}
              >
                <Icon
                  className="size-4"
                  strokeWidth={active ? 2.3 : 1.9}
                  aria-hidden="true"
                />
                {item.label}
              </Link>
            );
          })}
        </nav>

        <div className="mt-5 space-y-2">
          <RunStatusChip />
          {desktopMode && <DesktopHealthChip status={desktopStatus} />}
        </div>

        <div className="mt-auto space-y-3 rounded-2xl border border-sidebar-border bg-card/85 p-3">
          <div className="min-w-0">
            <p className="truncate text-xs font-medium text-foreground">
              {accountLabel}
            </p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {desktopMode ? "Stored on this device" : "Personal search"}
            </p>
          </div>

          <ThemeControl preference={themePreference} onChange={updateTheme} />

          {!desktopMode && (
            <button
              type="button"
              onClick={() => signOut({ callbackUrl: "/login" })}
              className="flex min-h-8 w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
            >
              <LogOut className="size-3.5" aria-hidden="true" />
              Sign out
            </button>
          )}
        </div>
      </aside>

      <div className="min-w-0">
        <header className="sticky top-0 z-30 flex h-16 items-center justify-between gap-2 border-b border-border/80 bg-background/90 px-4 backdrop-blur-xl lg:hidden">
          <Brand />
          <div className="flex min-w-0 items-center gap-2">
            <RunStatusChip compact />

            <Popover.Root>
              <Popover.Trigger
                aria-label="Account and appearance menu"
                className="inline-flex min-h-9 items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1.5 text-xs font-medium text-foreground shadow-sm transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
              >
                <UserCircle2 className="size-4 text-muted-foreground" aria-hidden="true" />
                <span className="max-w-[96px] truncate">
                  {desktopMode ? "Local" : "Account"}
                </span>
                <ChevronDown className="size-3.5 text-muted-foreground" aria-hidden="true" />
              </Popover.Trigger>

              <Popover.Portal>
                <Popover.Positioner sideOffset={8} align="end" className="z-[110]">
                  <Popover.Popup className="w-72 max-w-[calc(100vw-1.5rem)] space-y-3 rounded-2xl border border-border bg-popover p-4 text-popover-foreground shadow-xl outline-none">
                    <div className="min-w-0 border-b border-border pb-3">
                      <p className="truncate text-sm font-semibold text-foreground">
                        {accountLabel}
                      </p>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        {desktopMode ? "Stored on this device" : "Personal search"}
                      </p>
                    </div>

                    {desktopMode && desktopStatus && (
                      <DesktopHealthChip status={desktopStatus} />
                    )}

                    <div className="space-y-1.5">
                      <p className="text-xs font-medium text-muted-foreground">
                        Appearance
                      </p>
                      <ThemeControl
                        preference={themePreference}
                        onChange={updateTheme}
                        compact
                      />
                    </div>

                    <div className="flex flex-col gap-1 border-t border-border pt-2">
                      <Link
                        href="/settings"
                        className="flex min-h-9 items-center gap-2 rounded-xl px-2.5 py-2 text-sm font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
                      >
                        <Settings className="size-4 text-muted-foreground" aria-hidden="true" />
                        Settings
                      </Link>
                      {!desktopMode && (
                        <button
                          type="button"
                          onClick={() => signOut({ callbackUrl: "/login" })}
                          className="flex min-h-9 w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left text-sm font-medium text-danger-fg transition-colors hover:bg-danger-bg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
                        >
                          <LogOut className="size-4" aria-hidden="true" />
                          Sign out
                        </button>
                      )}
                    </div>
                  </Popover.Popup>
                </Popover.Positioner>
              </Popover.Portal>
            </Popover.Root>
          </div>
        </header>

        <main
          id="main"
          tabIndex={-1}
          className="mx-auto w-full max-w-[1240px] px-4 pb-32 pt-6 focus:outline-none sm:px-6 lg:px-10 lg:pb-12 lg:pt-8"
        >
          {children}
        </main>

        <nav
          className="fixed inset-x-3 bottom-[max(0.75rem,env(safe-area-inset-bottom))] z-40 grid grid-cols-4 rounded-2xl border border-border bg-card/95 p-1.5 shadow-[0_14px_40px_rgba(35,30,75,0.18)] backdrop-blur-xl lg:hidden"
          aria-label="Mobile navigation"
        >
          {navigation.map((item) => {
            const active = pathname === item.href;
            const Icon = item.icon;
            return (
              <Link
                key={item.href}
                href={item.href}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "flex min-h-11 flex-col items-center justify-center gap-1 rounded-xl py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
                  active
                    ? "bg-primary/10 text-primary dark:bg-white/10 dark:text-white"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <Icon className="size-4" aria-hidden="true" />
                {item.label}
              </Link>
            );
          })}
        </nav>
      </div>
    </div>
  );
}
