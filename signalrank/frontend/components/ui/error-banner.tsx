"use client";

import * as React from "react";
import { AlertTriangle, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export interface ErrorBannerProps {
  message: string;
  title?: string;
  detail?: string;
  onRetry?: () => void;
  retryLabel?: string;
  retrying?: boolean;
  className?: string;
}

export function ErrorBanner({
  message,
  title,
  detail,
  onRetry,
  retryLabel = "Try again",
  retrying = false,
  className,
}: ErrorBannerProps) {
  const showDetail = Boolean(detail && detail.trim() && detail.trim() !== message.trim());

  return (
    <div
      role="alert"
      className={cn(
        "flex flex-col gap-3 rounded-2xl border border-danger-border bg-danger-bg px-4 py-3.5 text-sm text-danger-fg sm:flex-row sm:items-start sm:justify-between",
        className,
      )}
    >
      <div className="flex min-w-0 items-start gap-2.5">
        <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
        <div className="min-w-0">
          {title && <p className="font-semibold">{title}</p>}
          <p className={cn(title ? "mt-0.5 opacity-95" : "font-medium")}>
            {message}
          </p>
          {showDetail && (
            <details className="mt-2 text-xs">
              <summary className="cursor-pointer font-medium underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background rounded">
                Details
              </summary>
              <p className="mt-1.5 break-words rounded-lg border border-danger-border/60 bg-background/60 p-2 font-mono text-[11px] text-foreground">
                {detail}
              </p>
            </details>
          )}
        </div>
      </div>
      {onRetry && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={retrying}
          onClick={onRetry}
          className="shrink-0 border-danger-border bg-background text-foreground hover:bg-muted"
        >
          <RotateCcw className="size-3.5" aria-hidden="true" />
          {retrying ? "Retrying…" : retryLabel}
        </Button>
      )}
    </div>
  );
}
