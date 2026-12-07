"use client";

import * as React from "react";
import { Popover } from "@base-ui/react/popover";
import { HelpCircle } from "lucide-react";
import {
  getScoreBand,
  SCORE_BANDS,
  SCORE_FACTOR_WEIGHTS,
  type ScoreBandTone,
} from "@/lib/ui-constants";
import { cn } from "@/lib/utils";

const TONE_CLASSES: Record<ScoreBandTone, string> = {
  success: "border-success-border bg-success-bg text-success-fg",
  primary:
    "border-primary/25 bg-primary/10 text-primary dark:border-indigo-400/30 dark:bg-indigo-500/15 dark:text-indigo-200",
  warning: "border-warning-border bg-warning-bg text-warning-fg",
  muted: "border-border bg-muted text-muted-foreground",
};

export interface HowMatchingWorksPopoverProps {
  triggerLabel?: string;
  iconOnly?: boolean;
  className?: string;
}

export function HowMatchingWorksPopover({
  triggerLabel = "How matching works",
  iconOnly = false,
  className,
}: HowMatchingWorksPopoverProps) {
  return (
    <Popover.Root>
      <Popover.Trigger
        aria-label={triggerLabel}
        className={cn(
          "inline-flex items-center justify-center gap-1 rounded-full text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
          iconOnly ? "size-7 hover:bg-muted" : "px-2 py-1 hover:bg-muted",
          className,
        )}
      >
        <HelpCircle className="size-3.5 shrink-0" aria-hidden="true" />
        {!iconOnly && <span>{triggerLabel}</span>}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner sideOffset={8} align="end" className="z-[110]">
          <Popover.Popup className="w-80 max-w-[calc(100vw-2rem)] rounded-2xl border border-border bg-popover p-4 text-popover-foreground shadow-xl outline-none">
            <Popover.Title className="text-sm font-semibold text-foreground">
              How match scores work
            </Popover.Title>
            <Popover.Description className="mt-1 text-xs leading-5 text-muted-foreground">
              Each role is scored from 0–100% by combining six signals tailored to your resume and preferences.
            </Popover.Description>

            <div className="mt-3 flex flex-wrap gap-1.5">
              <span className="rounded-full border border-success-border bg-success-bg px-2 py-0.5 text-xs font-medium text-success-fg">
                {SCORE_BANDS.EXCELLENT_MIN}%+ Excellent
              </span>
              <span className="rounded-full border border-primary/25 bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary dark:border-indigo-400/30 dark:bg-indigo-500/15 dark:text-indigo-200">
                {SCORE_BANDS.STRONG_MIN}–{SCORE_BANDS.EXCELLENT_MIN - 1}% Strong
              </span>
              <span className="rounded-full border border-warning-border bg-warning-bg px-2 py-0.5 text-xs font-medium text-warning-fg">
                {SCORE_BANDS.POSSIBLE_MIN}–{SCORE_BANDS.STRONG_MIN - 1}% Possible
              </span>
            </div>

            <dl className="mt-3 space-y-1.5 border-t border-border pt-3 text-xs">
              {SCORE_FACTOR_WEIGHTS.map((factor) => (
                <div
                  key={factor.key}
                  className="flex items-center justify-between gap-2"
                >
                  <dt className="text-foreground">{factor.label}</dt>
                  <dd className="font-mono text-muted-foreground">
                    {factor.weightLabel}
                  </dd>
                </div>
              ))}
            </dl>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

export interface ScoreBadgeProps {
  score: number | null | undefined;
  compact?: boolean;
  showExplain?: boolean;
  className?: string;
}

export function ScoreBadge({
  score,
  compact = false,
  showExplain = false,
  className,
}: ScoreBadgeProps) {
  const band = getScoreBand(score);
  const rounded =
    score == null || Number.isNaN(score) ? null : Math.round(score);
  const scoreText = rounded == null ? "—" : `${rounded}%`;
  const accessibleText =
    rounded == null
      ? "Unscored role"
      : `${rounded}% match, ${band.label}`;

  return (
    <span className={cn("inline-flex items-center gap-1", className)}>
      <span
        aria-label={accessibleText}
        title={rounded == null ? band.label : `${scoreText} · ${band.label}`}
        className={cn(
          "inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-semibold tabular-nums whitespace-nowrap",
          TONE_CLASSES[band.tone],
        )}
      >
        <span>{scoreText}</span>
        <span aria-hidden="true" className="opacity-60">
          ·
        </span>
        <span aria-hidden="true">
          {compact ? band.shortLabel : band.label}
        </span>
      </span>
      {showExplain && <HowMatchingWorksPopover iconOnly />}
    </span>
  );
}
