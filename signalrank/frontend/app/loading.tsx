import { Sparkles } from "lucide-react";

export default function RootLoading() {
  return (
    <main
      className="grid min-h-screen place-items-center bg-background px-4"
      role="status"
      aria-live="polite"
    >
      <div className="text-center">
        <span className="mx-auto grid size-10 animate-pulse place-items-center rounded-xl bg-primary text-primary-foreground">
          <Sparkles className="size-4" aria-hidden="true" />
        </span>
        <p className="mt-3 text-sm text-muted-foreground">Loading SignalRank…</p>
      </div>
    </main>
  );
}
