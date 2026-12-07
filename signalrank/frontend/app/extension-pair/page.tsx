"use client";

import { useEffect, useState } from "react";
import { CheckCircle2, Chrome, Copy, LoaderCircle, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";

type PairState = "pairing" | "connected" | "not_detected" | "invalid";

export default function ExtensionPairPage() {
  const [state, setState] = useState<PairState>("pairing");
  const [errorDetail, setErrorDetail] = useState("");
  const [pairPayload, setPairPayload] = useState("");
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (typeof window === "undefined") return;

    const rawHash = window.location.hash.replace(/^#/, "");
    const params = new URLSearchParams(rawHash);
    const code = params.get("code")?.trim() ?? "";
    const apiBaseUrl = params.get("api")?.trim() ?? "";

    // Wipe URL fragment immediately so the 60s code is not left in browser history
    window.history.replaceState(null, "", "/extension-pair");

    if (!code || !apiBaseUrl) {
      queueMicrotask(() => {
        setState("invalid");
        setErrorDetail("Missing or invalid pairing code in URL.");
      });
      return;
    }

    const base64Url = btoa(JSON.stringify({ apiBaseUrl, code }))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    const payload = `sr-pair:${base64Url}`;
    queueMicrotask(() => setPairPayload(payload));

    let settled = false;
    let retryTimer: number | null = null;
    let timeoutTimer: number | null = null;

    const cleanup = () => {
      if (retryTimer !== null) window.clearInterval(retryTimer);
      if (timeoutTimer !== null) window.clearTimeout(timeoutTimer);
      window.removeEventListener("message", onMessage);
    };

    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      if (
        event.data?.source === "signalrank-extension" &&
        event.data?.type === "SIGNALRANK_PAIR_RESULT"
      ) {
        settled = true;
        cleanup();
        if (event.data.ok) {
          setState("connected");
        } else {
          setState("invalid");
          setErrorDetail(
            event.data.error || "Pairing code was rejected or expired.",
          );
        }
      }
    };

    const sendPairMessage = () => {
      if (settled) return;
      window.postMessage(
        {
          source: "signalrank-web",
          type: "SIGNALRANK_PAIR_CODE",
          code,
          apiBaseUrl,
        },
        window.location.origin,
      );
    };

    window.addEventListener("message", onMessage);
    sendPairMessage();

    // Retry briefly while content script attaches (up to 3 seconds)
    retryTimer = window.setInterval(sendPairMessage, 400);
    timeoutTimer = window.setTimeout(() => {
      if (!settled) {
        cleanup();
        setState("not_detected");
      }
    }, 3000);

    return cleanup;
  }, []);

  async function handleCopy() {
    if (!pairPayload) return;
    await navigator.clipboard.writeText(pairPayload);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2000);
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-background p-6 text-foreground">
      <div className="w-full max-w-md space-y-5 rounded-xl border border-border bg-card p-6 shadow-sm">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-primary/10 text-primary">
            <Chrome className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-lg font-semibold">SignalRank Extension Pairing</h1>
            <p className="text-xs text-muted-foreground">
              Connecting your Chrome extension to SignalRank
            </p>
          </div>
        </div>

        {state === "pairing" && (
          <div className="flex items-center gap-3 rounded-lg border border-border bg-background/60 p-4 text-sm">
            <LoaderCircle className="h-5 w-5 animate-spin text-primary" />
            <span>Pairing with SignalRank Autofill extension...</span>
          </div>
        )}

        {state === "connected" && (
          <div className="space-y-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-4 text-sm text-emerald-700 dark:text-emerald-300">
            <div className="flex items-center gap-2 font-medium">
              <CheckCircle2 className="h-5 w-5" />
              Connected!
            </div>
            <p className="text-xs opacity-90">
              Your Chrome extension is now paired. You can close this tab and return to SignalRank.
            </p>
          </div>
        )}

        {state === "not_detected" && (
          <div className="space-y-3 rounded-lg border border-amber-500/30 bg-amber-500/10 p-4 text-sm">
            <div className="font-medium text-amber-700 dark:text-amber-300">
              Extension Not Detected
            </div>
            <p className="text-xs text-muted-foreground">
              Make sure the SignalRank Autofill extension is installed and enabled in Chrome (if using an unpacked build, load <code className="rounded bg-muted px-1 py-0.5">signalrank/extension/dist</code> via <code className="rounded bg-muted px-1 py-0.5">chrome://extensions</code> with Developer Mode enabled).
            </p>
            {pairPayload && (
              <div className="space-y-2 pt-1">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={handleCopy}
                  className="w-full"
                >
                  <Copy className="mr-2 h-3.5 w-3.5" />
                  {copied ? "Copied!" : "Copy Pairing Code (sr-pair:...)"}
                </Button>
              </div>
            )}
          </div>
        )}

        {state === "invalid" && (
          <div className="space-y-2 rounded-lg border border-destructive/30 bg-destructive/10 p-4 text-sm text-destructive">
            <div className="flex items-center gap-2 font-medium">
              <XCircle className="h-5 w-5" />
              Invalid or Expired Code
            </div>
            <p className="text-xs opacity-90">
              {errorDetail || "Please generate a new pairing code from SignalRank Settings."}
            </p>
          </div>
        )}
      </div>
    </main>
  );
}
