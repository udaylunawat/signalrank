"use client";

import * as React from "react";
import Link from "next/link";
import { AlertCircle, CheckCircle2, Info, X } from "lucide-react";
import { cn } from "@/lib/utils";

export type ToastTone = "default" | "success" | "warning" | "danger";

export interface ToastAction {
  label: string;
  onClick?: () => void;
  href?: string;
}

export interface ToastOptions {
  id?: string;
  title: string;
  description?: string;
  tone?: ToastTone;
  durationMs?: number;
  action?: ToastAction;
  secondaryAction?: ToastAction;
  /** Called if the toast expires or is dismissed without clicking `action`. */
  onExpire?: () => void;
}

interface ToastItem extends ToastOptions {
  id: string;
  tone: ToastTone;
  durationMs: number;
}

interface ToastContextValue {
  toast: (options: ToastOptions) => string;
  dismiss: (id: string, opts?: { skipExpire?: boolean }) => void;
  dismissAll: () => void;
}

const noopContext: ToastContextValue = {
  toast: () => "",
  dismiss: () => {},
  dismissAll: () => {},
};

const ToastContext = React.createContext<ToastContextValue>(noopContext);

const MAX_VISIBLE_TOASTS = 4;

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = React.useState<ToastItem[]>([]);
  const timersRef = React.useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const expireCallbacksRef = React.useRef<Map<string, () => void>>(new Map());
  const remainingRef = React.useRef<Map<string, number>>(new Map());
  const startedAtRef = React.useRef<Map<string, number>>(new Map());

  const clearTimer = React.useCallback((id: string) => {
    const timer = timersRef.current.get(id);
    if (timer) {
      clearTimeout(timer);
      timersRef.current.delete(id);
    }
  }, []);

  const finalizeRemove = React.useCallback(
    (id: string, runExpire: boolean) => {
      clearTimer(id);
      remainingRef.current.delete(id);
      startedAtRef.current.delete(id);
      const onExpire = expireCallbacksRef.current.get(id);
      expireCallbacksRef.current.delete(id);
      setToasts((prev) => prev.filter((item) => item.id !== id));
      if (runExpire && onExpire) {
        onExpire();
      }
    },
    [clearTimer],
  );

  const scheduleDismiss = React.useCallback(
    (id: string, ms: number) => {
      if (ms <= 0 || !Number.isFinite(ms)) return;
      clearTimer(id);
      remainingRef.current.set(id, ms);
      startedAtRef.current.set(id, Date.now());
      const timer = setTimeout(() => {
        finalizeRemove(id, true);
      }, ms);
      timersRef.current.set(id, timer);
    },
    [clearTimer, finalizeRemove],
  );

  const pauseToast = React.useCallback(
    (id: string) => {
      const startedAt = startedAtRef.current.get(id);
      const remaining = remainingRef.current.get(id);
      if (startedAt == null || remaining == null) return;
      clearTimer(id);
      const elapsed = Date.now() - startedAt;
      remainingRef.current.set(id, Math.max(1000, remaining - elapsed));
    },
    [clearTimer],
  );

  const resumeToast = React.useCallback(
    (id: string) => {
      const remaining = remainingRef.current.get(id);
      if (remaining == null) return;
      scheduleDismiss(id, remaining);
    },
    [scheduleDismiss],
  );

  const dismiss = React.useCallback(
    (id: string, opts?: { skipExpire?: boolean }) => {
      finalizeRemove(id, !opts?.skipExpire);
    },
    [finalizeRemove],
  );

  const dismissAll = React.useCallback(() => {
    const ids = Array.from(timersRef.current.keys());
    ids.forEach((id) => clearTimer(id));
    timersRef.current.clear();
    remainingRef.current.clear();
    startedAtRef.current.clear();
    const callbacks = Array.from(expireCallbacksRef.current.values());
    expireCallbacksRef.current.clear();
    setToasts([]);
    callbacks.forEach((cb) => cb());
  }, [clearTimer]);

  const toast = React.useCallback(
    (options: ToastOptions): string => {
      const id =
        options.id ??
        `toast-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const durationMs =
        options.durationMs ?? (options.action ? 8_000 : 5_000);
      const item: ToastItem = {
        ...options,
        id,
        tone: options.tone ?? "default",
        durationMs,
      };

      if (options.onExpire) {
        expireCallbacksRef.current.set(id, options.onExpire);
      } else {
        expireCallbacksRef.current.delete(id);
      }

      setToasts((prev) => {
        const filtered = prev.filter((existing) => existing.id !== id);
        const next = [...filtered, item];
        if (next.length > MAX_VISIBLE_TOASTS) {
          const evicted = next.slice(0, next.length - MAX_VISIBLE_TOASTS);
          evicted.forEach((ev) => {
            clearTimer(ev.id);
            const cb = expireCallbacksRef.current.get(ev.id);
            expireCallbacksRef.current.delete(ev.id);
            if (cb) cb();
          });
          return next.slice(-MAX_VISIBLE_TOASTS);
        }
        return next;
      });

      scheduleDismiss(id, durationMs);
      return id;
    },
    [clearTimer, scheduleDismiss],
  );

  React.useEffect(() => {
    const timers = timersRef.current;
    return () => {
      timers.forEach((timer) => clearTimeout(timer));
      timers.clear();
    };
  }, []);

  const contextValue = React.useMemo(
    () => ({ toast, dismiss, dismissAll }),
    [toast, dismiss, dismissAll],
  );

  return (
    <ToastContext.Provider value={contextValue}>
      {children}
      <div
        role="region"
        aria-label="Notifications"
        className="pointer-events-none fixed inset-x-3 bottom-[max(5.5rem,calc(4.75rem+env(safe-area-inset-bottom)))] z-[120] flex flex-col items-end gap-2 sm:left-auto sm:right-5 sm:w-full sm:max-w-sm lg:bottom-6"
      >
        {toasts.map((item) => {
          const isAlert = item.tone === "danger";
          const Icon =
            item.tone === "success"
              ? CheckCircle2
              : item.tone === "danger" || item.tone === "warning"
                ? AlertCircle
                : Info;
          const toneClasses = {
            default: "border-border bg-card text-card-foreground",
            success: "border-success-border bg-success-bg text-success-fg",
            warning: "border-warning-border bg-warning-bg text-warning-fg",
            danger: "border-danger-border bg-danger-bg text-danger-fg",
          }[item.tone];

          return (
            <div
              key={item.id}
              role={isAlert ? "alert" : "status"}
              aria-live={isAlert ? "assertive" : "polite"}
              aria-atomic="true"
              onMouseEnter={() => pauseToast(item.id)}
              onMouseLeave={() => resumeToast(item.id)}
              onFocus={() => pauseToast(item.id)}
              onBlur={() => resumeToast(item.id)}
              className={cn(
                "pointer-events-auto flex w-full items-start gap-3 rounded-2xl border px-4 py-3 shadow-lg backdrop-blur-xl",
                toneClasses,
              )}
            >
              <Icon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium leading-5">{item.title}</p>
                {item.description && (
                  <p className="mt-0.5 text-xs leading-5 opacity-85">
                    {item.description}
                  </p>
                )}
                {(item.secondaryAction || item.action) && (
                  <div className="mt-2 flex flex-wrap items-center gap-3">
                    {item.secondaryAction &&
                      (item.secondaryAction.href ? (
                        <Link
                          href={item.secondaryAction.href}
                          onClick={() => {
                            item.secondaryAction?.onClick?.();
                            dismiss(item.id);
                          }}
                          className="rounded text-xs font-semibold underline underline-offset-4 hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
                        >
                          {item.secondaryAction.label}
                        </Link>
                      ) : (
                        <button
                          type="button"
                          onClick={() => {
                            item.secondaryAction?.onClick?.();
                            dismiss(item.id);
                          }}
                          className="rounded text-xs font-semibold underline underline-offset-4 hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
                        >
                          {item.secondaryAction.label}
                        </button>
                      ))}
                    {item.action &&
                      (item.action.href ? (
                        <Link
                          href={item.action.href}
                          onClick={() => {
                            item.action?.onClick?.();
                            dismiss(item.id, { skipExpire: true });
                          }}
                          className="rounded-lg border border-current/25 px-2.5 py-1 text-xs font-semibold transition-opacity hover:opacity-85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
                        >
                          {item.action.label}
                        </Link>
                      ) : (
                        <button
                          type="button"
                          onClick={() => {
                            item.action?.onClick?.();
                            dismiss(item.id, { skipExpire: true });
                          }}
                          className="rounded-lg border border-current/25 px-2.5 py-1 text-xs font-semibold transition-opacity hover:opacity-85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
                        >
                          {item.action.label}
                        </button>
                      ))}
                  </div>
                )}
              </div>
              <button
                type="button"
                aria-label="Dismiss notification"
                onClick={() => dismiss(item.id)}
                className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg opacity-75 transition-opacity hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
              >
                <X className="size-3.5" aria-hidden="true" />
              </button>
            </div>
          );
        })}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast(): ToastContextValue {
  return React.useContext(ToastContext);
}
