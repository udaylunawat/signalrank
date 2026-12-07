import Link from "next/link";
import { Compass } from "lucide-react";
import { buttonVariants } from "@/components/ui/button-variants";
import { cn } from "@/lib/utils";

export const metadata = {
  title: "Page not found",
};

export default function NotFound() {
  return (
    <main className="grid min-h-screen place-items-center bg-background px-4 py-12">
      <section className="surface-panel w-full max-w-md p-6 text-center sm:p-8">
        <div className="mx-auto grid size-12 place-items-center rounded-2xl border border-border bg-muted text-foreground">
          <Compass className="size-5" aria-hidden="true" />
        </div>
        <h1 className="mt-4 text-xl font-semibold tracking-[-0.02em] text-foreground">
          Page not found
        </h1>
        <p className="mt-2 text-sm leading-6 text-muted-foreground">
          The page you are looking for doesn&apos;t exist or may have moved.
        </p>
        <div className="mt-6 flex flex-wrap items-center justify-center gap-2.5">
          <Link href="/dashboard" className={cn(buttonVariants(), "rounded-xl")}>
            Go to overview
          </Link>
          <Link
            href="/jobs"
            className={cn(buttonVariants({ variant: "outline" }), "rounded-xl")}
          >
            Browse matches
          </Link>
        </div>
      </section>
    </main>
  );
}
