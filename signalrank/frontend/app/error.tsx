"use client";

import Link from "next/link";
import { AlertTriangle, RotateCcw } from "lucide-react";
import { Button, buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <main className="grid min-h-screen place-items-center bg-background px-4 py-12">
      <section
        role="alert"
        className="surface-panel w-full max-w-md p-6 text-center sm:p-8"
      >
        <div className="mx-auto grid size-12 place-items-center rounded-2xl border border-danger-border bg-danger-bg text-danger-fg">
          <AlertTriangle className="size-5" aria-hidden="true" />
        </div>
        <h1 className="mt-4 text-xl font-semibold tracking-[-0.02em] text-foreground">
          Something went wrong
        </h1>
        <p className="mt-2 text-sm leading-6 text-muted-foreground">
          An unexpected error interrupted this page. Your saved jobs and settings are safe.
        </p>
        {error?.message && (
          <details className="mt-4 rounded-xl border border-border bg-muted/40 p-3 text-left text-xs text-muted-foreground">
            <summary className="cursor-pointer font-medium text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background rounded">
              Technical details
            </summary>
            <p className="mt-2 break-words font-mono text-[11px]">{error.message}</p>
          </details>
        )}
        <div className="mt-6 flex flex-wrap items-center justify-center gap-2.5">
          <Button type="button" onClick={reset} className="rounded-xl">
            <RotateCcw className="size-4" aria-hidden="true" />
            Try again
          </Button>
          <Link
            href="/dashboard"
            className={cn(buttonVariants({ variant: "outline" }), "rounded-xl")}
          >
            Back to overview
          </Link>
        </div>
      </section>
    </main>
  );
}
