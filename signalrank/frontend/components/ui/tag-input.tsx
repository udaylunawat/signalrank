"use client";

import * as React from "react";
import { Plus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

export interface TagInputProps {
  value: string[];
  onChange: (next: string[]) => void;
  id?: string;
  label?: string;
  ariaLabel?: string;
  placeholder?: string;
  helperText?: string;
  disabled?: boolean;
  maxItems?: number;
  suggestions?: string[];
  className?: string;
}

export function TagInput({
  value,
  onChange,
  id,
  label,
  ariaLabel,
  placeholder = "Type and press Enter",
  helperText,
  disabled = false,
  maxItems,
  suggestions = [],
  className,
}: TagInputProps) {
  const [draft, setDraft] = React.useState("");
  const generatedId = React.useId();
  const inputId = id ?? generatedId;

  const commitRaw = React.useCallback(
    (raw: string) => {
      const parts = raw
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean);
      if (parts.length === 0) return;

      const existingLower = new Set(value.map((item) => item.toLowerCase()));
      const next = [...value];
      for (const part of parts) {
        if (maxItems != null && next.length >= maxItems) break;
        const lower = part.toLowerCase();
        if (!existingLower.has(lower)) {
          existingLower.add(lower);
          next.push(part);
        }
      }
      if (next.length !== value.length) {
        onChange(next);
      }
      setDraft("");
    },
    [maxItems, onChange, value],
  );

  const removeTag = React.useCallback(
    (target: string) => {
      onChange(value.filter((item) => item !== target));
    },
    [onChange, value],
  );

  const remainingSuggestions = React.useMemo(() => {
    const selected = new Set(value.map((item) => item.toLowerCase()));
    return suggestions.filter((item) => !selected.has(item.toLowerCase()));
  }, [suggestions, value]);

  const atLimit = maxItems != null && value.length >= maxItems;

  return (
    <div className={cn("space-y-2", className)}>
      {label && (
        <label
          htmlFor={inputId}
          className="block text-sm font-medium text-foreground"
        >
          {label}
        </label>
      )}

      {value.length > 0 && (
        <div
          className="flex flex-wrap gap-1.5"
          role="list"
          aria-label={label ? `${label} selected` : ariaLabel ?? "Selected tags"}
        >
          {value.map((item) => (
            <span
              key={item}
              role="listitem"
              className="inline-flex items-center gap-1 rounded-full border border-border bg-secondary pl-3 pr-1 py-0.5 text-xs font-medium text-secondary-foreground"
            >
              <span>{item}</span>
              <button
                type="button"
                disabled={disabled}
                onClick={() => removeTag(item)}
                aria-label={`Remove ${item}`}
                className="inline-flex size-6 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:opacity-50"
              >
                <X className="size-3.5" aria-hidden="true" />
              </button>
            </span>
          ))}
        </div>
      )}

      <div className="flex gap-2">
        <Input
          id={inputId}
          value={draft}
          disabled={disabled || atLimit}
          aria-label={!label ? ariaLabel ?? placeholder : undefined}
          placeholder={atLimit ? `Limit of ${maxItems} reached` : placeholder}
          onChange={(event) => {
            const nextVal = event.target.value;
            if (nextVal.includes(",")) {
              commitRaw(nextVal);
            } else {
              setDraft(nextVal);
            }
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              if (draft.trim()) {
                event.preventDefault();
                commitRaw(draft);
              }
            } else if (event.key === "Backspace" && !draft && value.length > 0) {
              event.preventDefault();
              removeTag(value[value.length - 1]);
            }
          }}
          onBlur={() => {
            if (draft.trim()) commitRaw(draft);
          }}
        />
        <Button
          type="button"
          variant="outline"
          disabled={disabled || atLimit || !draft.trim()}
          onClick={() => commitRaw(draft)}
          className="shrink-0"
        >
          <Plus className="size-3.5" aria-hidden="true" />
          Add
        </Button>
      </div>

      {helperText && (
        <p className="text-xs text-muted-foreground">{helperText}</p>
      )}

      {remainingSuggestions.length > 0 && !atLimit && (
        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
          <span className="text-xs text-muted-foreground">Suggestions:</span>
          {remainingSuggestions.map((suggestion) => (
            <button
              key={suggestion}
              type="button"
              disabled={disabled}
              onClick={() => commitRaw(suggestion)}
              className="inline-flex min-h-7 items-center gap-1 rounded-full border border-border bg-card px-2.5 py-0.5 text-xs font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:opacity-50"
            >
              <Plus className="size-3 text-muted-foreground" aria-hidden="true" />
              {suggestion}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
