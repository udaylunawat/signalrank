"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useSession } from "next-auth/react";
import {
  Check,
  Chrome,
  Copy,
  KeyRound,
  LoaderCircle,
  Pencil,
  Plus,
  RefreshCw,
  ShieldAlert,
  Trash2,
  Unplug,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ApiError, api } from "@/lib/api";
import { isDesktopMode, isDesktopRuntime, openExternalUrl } from "@/lib/desktop";
import { friendlyError } from "@/lib/ui-constants";
import type { AutofillFacts, ExtensionStatus, QaEntry } from "@/types";

const FACT_FIELDS: Array<{
  key: keyof AutofillFacts;
  label: string;
  placeholder: string;
  type?: string;
}> = [
  { key: "full_name", label: "Full Name", placeholder: "Jane Doe" },
  { key: "email", label: "Email", placeholder: "jane@example.com", type: "email" },
  { key: "phone", label: "Phone", placeholder: "+91 98765 43210", type: "tel" },
  { key: "city", label: "City", placeholder: "Bengaluru" },
  { key: "country", label: "Country", placeholder: "India" },
  { key: "linkedin_url", label: "LinkedIn URL", placeholder: "https://linkedin.com/in/janedoe", type: "url" },
  { key: "github_url", label: "GitHub URL", placeholder: "https://github.com/janedoe", type: "url" },
  { key: "portfolio_url", label: "Portfolio / Website", placeholder: "https://janedoe.dev", type: "url" },
  { key: "years_of_experience", label: "Years of Experience", placeholder: "5" },
  { key: "current_company", label: "Current Company", placeholder: "Acme Corp" },
  { key: "current_title", label: "Current Title", placeholder: "Senior Software Engineer" },
  { key: "notice_period_days", label: "Notice Period (days)", placeholder: "30" },
  { key: "current_ctc", label: "Current CTC", placeholder: "24 LPA" },
  { key: "expected_ctc", label: "Expected CTC", placeholder: "32 LPA" },
  { key: "work_authorization", label: "Work Authorization", placeholder: "Authorized to work without sponsorship" },
];

export default function ExtensionSettings({ token }: { token: string }) {
  const [status, setStatus] = useState<ExtensionStatus | null>(null);
  const [extensionDetected, setExtensionDetected] = useState<boolean | null>(null);
  const [loading, setLoading] = useState(true);

  const [pairing, setPairing] = useState(false);
  const [copyingCode, setCopyingCode] = useState(false);
  const [copiedPayload, setCopiedPayload] = useState<string | null>(null);
  const [codeCountdown, setCodeCountdown] = useState<number>(0);
  const [revoking, setRevoking] = useState(false);
  const [connectionNotice, setConnectionNotice] = useState("");
  const [connectionError, setConnectionError] = useState("");

  const [facts, setFacts] = useState<AutofillFacts>({});
  const [savingFacts, setSavingFacts] = useState(false);
  const [factsSaved, setFactsSaved] = useState(false);
  const [factsError, setFactsError] = useState("");

  const [qaBank, setQaBank] = useState<QaEntry[]>([]);
  const [qaQuestion, setQaQuestion] = useState("");
  const [qaAnswer, setQaAnswer] = useState("");
  const [editingQaId, setEditingQaId] = useState<string | null>(null);
  const [savingQa, setSavingQa] = useState(false);
  const [qaError, setQaError] = useState("");
  const [deletingQaId, setDeletingQaId] = useState<string | null>(null);

  const pingExtension = useCallback(() => {
    if (typeof window === "undefined") return;
    setExtensionDetected(null);
    let settled = false;
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      if (
        event.data?.source === "signalrank-extension" &&
        event.data?.type === "SIGNALRANK_EXTENSION_PONG"
      ) {
        settled = true;
        setExtensionDetected(true);
        window.removeEventListener("message", onMessage);
      }
    };
    window.addEventListener("message", onMessage);
    window.postMessage(
      { source: "signalrank-web", type: "SIGNALRANK_EXTENSION_PING" },
      window.location.origin,
    );
    window.setTimeout(() => {
      if (!settled) {
        setExtensionDetected(false);
        window.removeEventListener("message", onMessage);
      }
    }, 1000);
  }, []);

  const { update: updateSession } = useSession();
  const reconnectedRef = useRef(false);
  const [reconnecting, setReconnecting] = useState(false);

  const reconnectDesktopSession = useCallback(async () => {
    setReconnecting(true);
    try {
      const res = await fetch("/api/desktop-session", { method: "POST" });
      if (res.ok) {
        await updateSession();
        window.location.reload();
        return true;
      }
    } catch {
      // fall through
    } finally {
      setReconnecting(false);
    }
    return false;
  }, [updateSession]);

  const loadAll = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    try {
      const [extStatus, bundle] = await Promise.all([
        api.extension.status(token),
        api.extension.bundle(token),
      ]);
      setStatus(extStatus);
      setFacts(bundle.autofill_facts ?? {});
      setQaBank(bundle.qa_bank ?? []);
    } catch (err) {
      if (
        err instanceof ApiError &&
        err.status === 401 &&
        isDesktopMode() &&
        !reconnectedRef.current
      ) {
        reconnectedRef.current = true;
        const ok = await reconnectDesktopSession();
        if (ok) return;
      }
      setConnectionError(friendlyError(err, "extension settings").message);
    } finally {
      setLoading(false);
    }
  }, [token, reconnectDesktopSession]);

  useEffect(() => {
    void loadAll();
    pingExtension();
  }, [loadAll, pingExtension]);

  useEffect(() => {
    if (codeCountdown <= 0) return;
    const timer = window.setInterval(() => {
      setCodeCountdown((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [codeCountdown]);

  async function handleConnectExtension() {
    setPairing(true);
    setConnectionError("");
    setConnectionNotice("");
    try {
      const pair = await api.extension.createPairCode(token);
      setCopiedPayload(pair.pair_payload);
      setCodeCountdown(pair.expires_in);

      if (isDesktopRuntime()) {
        const pairUrl = `${window.location.origin}/extension-pair#code=${encodeURIComponent(
          pair.code,
        )}&api=${encodeURIComponent(pair.api_base_url)}`;
        await openExternalUrl(pairUrl);
        setConnectionNotice(
          "Opened Chrome to complete 1-click pairing. If Chrome did not open or the extension is not installed, copy the pairing code below.",
        );
        return;
      }

      // Web mode: send directly to pair_bridge.ts via postMessage
      const result = await new Promise<{ ok: boolean; error?: string }>((resolve) => {
        let settled = false;
        const onMessage = (event: MessageEvent) => {
          if (event.origin !== window.location.origin) return;
          if (
            event.data?.source === "signalrank-extension" &&
            event.data?.type === "SIGNALRANK_PAIR_RESULT"
          ) {
            settled = true;
            window.removeEventListener("message", onMessage);
            resolve({ ok: Boolean(event.data.ok), error: event.data.error });
          }
        };
        window.addEventListener("message", onMessage);
        window.postMessage(
          {
            source: "signalrank-web",
            type: "SIGNALRANK_PAIR_CODE",
            code: pair.code,
            apiBaseUrl: pair.api_base_url,
            mode: pair.server_mode,
          },
          window.location.origin,
        );
        window.setTimeout(() => {
          if (!settled) {
            window.removeEventListener("message", onMessage);
            resolve({
              ok: false,
              error:
                "Extension did not respond. Make sure SignalRank Autofill is installed in Chrome, or copy the pairing code below.",
            });
          }
        }, 3000);
      });

      if (result.ok) {
        setExtensionDetected(true);
        setConnectionNotice("Chrome extension paired successfully.");
        const nextStatus = await api.extension.status(token);
        setStatus(nextStatus);
      } else {
        setConnectionError(result.error ?? "Pairing failed.");
      }
    } catch (err) {
      setConnectionError(friendlyError(err, "extension pairing").message);
    } finally {
      setPairing(false);
    }
  }

  async function handleCopyPairingCode() {
    setCopyingCode(true);
    setConnectionError("");
    setConnectionNotice("");
    try {
      const pair = await api.extension.createPairCode(token);
      await navigator.clipboard.writeText(pair.pair_payload);
      setCopiedPayload(pair.pair_payload);
      setCodeCountdown(pair.expires_in);
      setConnectionNotice("60-second pairing code copied to clipboard.");
    } catch (err) {
      setConnectionError(friendlyError(err, "pairing code").message);
    } finally {
      setCopyingCode(false);
    }
  }

  async function handleRevoke() {
    setRevoking(true);
    setConnectionError("");
    setConnectionNotice("");
    try {
      await api.extension.revokeTokens(token);
      if (typeof window !== "undefined") {
        window.postMessage(
          { source: "signalrank-web", type: "SIGNALRANK_EXTENSION_REVOKE" },
          window.location.origin,
        );
      }
      const nextStatus = await api.extension.status(token);
      setStatus(nextStatus);
      setConnectionNotice("Extension tokens revoked.");
    } catch (err) {
      setConnectionError(friendlyError(err, "disconnecting extension").message);
    } finally {
      setRevoking(false);
    }
  }

  async function handleSaveFacts(event: React.FormEvent) {
    event.preventDefault();
    setSavingFacts(true);
    setFactsError("");
    setFactsSaved(false);
    try {
      const res = await api.extension.updateFacts(token, facts);
      setFacts(res.autofill_facts ?? facts);
      setFactsSaved(true);
      window.setTimeout(() => setFactsSaved(false), 2500);
    } catch (err) {
      setFactsError(friendlyError(err, "autofill facts").message);
    } finally {
      setSavingFacts(false);
    }
  }

  async function handleSaveQa(event: React.FormEvent) {
    event.preventDefault();
    if (!qaQuestion.trim() || !qaAnswer.trim()) return;
    setSavingQa(true);
    setQaError("");
    try {
      const res = await api.extension.upsertQa(token, {
        id: editingQaId ?? undefined,
        question: qaQuestion.trim(),
        answer: qaAnswer.trim(),
      });
      if (Array.isArray(res.qa_bank)) {
        setQaBank(res.qa_bank);
      } else if (res.item) {
        setQaBank((prev) => {
          const idx = prev.findIndex((item) => item.id === res.item.id);
          if (idx >= 0) {
            const next = [...prev];
            next[idx] = res.item;
            return next;
          }
          return [res.item, ...prev];
        });
      }
      setQaQuestion("");
      setQaAnswer("");
      setEditingQaId(null);
    } catch (err) {
      if (err instanceof ApiError && err.status === 422) {
        setQaError(err.message);
      } else {
        setQaError(friendlyError(err, "Q&A entry").message);
      }
    } finally {
      setSavingQa(false);
    }
  }

  async function handleDeleteQa(id: string) {
    setDeletingQaId(id);
    setQaError("");
    try {
      await api.extension.deleteQa(token, id);
      setQaBank((prev) => prev.filter((item) => item.id !== id));
      if (editingQaId === id) {
        setEditingQaId(null);
        setQaQuestion("");
        setQaAnswer("");
      }
    } catch (err) {
      setQaError(friendlyError(err, "deleting Q&A").message);
    } finally {
      setDeletingQaId(null);
    }
  }

  if (loading) {
    return (
      <section className="rounded-xl border border-border bg-card p-6">
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <LoaderCircle className="h-4 w-4 animate-spin" />
          Loading Chrome Extension & Autofill Profile...
        </div>
      </section>
    );
  }

  return (
    <section className="space-y-6 rounded-xl border border-border bg-card p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-lg font-semibold text-foreground">
            <Chrome className="h-5 w-5 text-primary" />
            Chrome Extension &amp; Autofill Profile
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Pair the SignalRank Autofill Chrome extension and manage your verified facts and reusable Q&amp;A bank.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span
            className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium ${
              status?.connected
                ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                : "bg-muted text-muted-foreground"
            }`}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                status?.connected ? "bg-emerald-500" : "bg-muted-foreground"
              }`}
            />
            {status?.connected
              ? `Paired (${status.token_count} active)`
              : "Not paired"}
          </span>
          {!isDesktopRuntime() && (
            <button
              type="button"
              onClick={pingExtension}
              className="inline-flex items-center gap-1 rounded-full border border-border px-2.5 py-1 text-xs text-muted-foreground hover:bg-accent"
              title="Re-check if Chrome extension is installed"
            >
              <RefreshCw className="h-3 w-3" />
              {extensionDetected === true
                ? "Extension detected"
                : extensionDetected === false
                  ? "Extension not detected"
                  : "Checking..."}
            </button>
          )}
        </div>
      </div>

      {/* Connection Card */}
      <div className="rounded-lg border border-border bg-background/60 p-4 space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            onClick={handleConnectExtension}
            disabled={pairing}
          >
            {pairing ? (
              <LoaderCircle className="mr-2 h-4 w-4 animate-spin" />
            ) : (
              <KeyRound className="mr-2 h-4 w-4" />
            )}
            Connect Chrome Extension
          </Button>
          <Button
            type="button"
            variant="outline"
            onClick={handleCopyPairingCode}
            disabled={copyingCode}
          >
            {copyingCode ? (
              <LoaderCircle className="mr-2 h-4 w-4 animate-spin" />
            ) : (
              <Copy className="mr-2 h-4 w-4" />
            )}
            Copy Pairing Code
            {codeCountdown > 0 ? ` (${codeCountdown}s)` : ""}
          </Button>
          {status?.connected && (
            <Button
              type="button"
              variant="outline"
              onClick={handleRevoke}
              disabled={revoking}
              className="text-destructive hover:text-destructive"
            >
              {revoking ? (
                <LoaderCircle className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <Unplug className="mr-2 h-4 w-4" />
              )}
              Disconnect / Revoke
            </Button>
          )}
        </div>

        {copiedPayload && codeCountdown > 0 && (
          <div className="rounded-md border border-border bg-muted/50 px-3 py-2 text-xs text-muted-foreground font-mono break-all">
            {copiedPayload}
          </div>
        )}
        {connectionNotice && (
          <p className="text-sm text-emerald-600 dark:text-emerald-400">
            {connectionNotice}
          </p>
        )}
        {connectionError && (
          <div className="flex flex-wrap items-center gap-2 text-sm text-destructive">
            <span>{connectionError}</span>
            {isDesktopMode() &&
              connectionError.toLowerCase().includes("session expired") && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={reconnecting}
                  onClick={() => void reconnectDesktopSession()}
                >
                  {reconnecting ? "Reconnecting..." : "Reconnect now"}
                </Button>
              )}
          </div>
        )}
      </div>

      {/* Verified Autofill Facts */}
      <form onSubmit={handleSaveFacts} className="space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-foreground">
              Verified Autofill Facts
            </h3>
            <p className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
              <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-amber-500" />
              Only saved verified facts are autofilled. Sensitive EEO, demographic, or government ID fields are never stored or auto-filled.
            </p>
          </div>
          <Button type="submit" size="sm" disabled={savingFacts}>
            {savingFacts ? (
              <LoaderCircle className="mr-2 h-3.5 w-3.5 animate-spin" />
            ) : factsSaved ? (
              <Check className="mr-2 h-3.5 w-3.5" />
            ) : null}
            {factsSaved ? "Saved" : "Save Facts"}
          </Button>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {FACT_FIELDS.map((field) => (
            <div key={field.key} className="space-y-1">
              <Label htmlFor={`fact-${field.key}`} className="text-xs">
                {field.label}
              </Label>
              <Input
                id={`fact-${field.key}`}
                type={field.type ?? "text"}
                value={facts[field.key] ?? ""}
                placeholder={field.placeholder}
                onChange={(e) =>
                  setFacts((prev) => ({
                    ...prev,
                    [field.key]: e.target.value,
                  }))
                }
              />
            </div>
          ))}
        </div>

        {factsError && <p className="text-sm text-destructive">{factsError}</p>}
      </form>

      {/* Saved Q&A Bank Manager */}
      <div className="space-y-4 border-t border-border pt-5">
        <div>
          <h3 className="text-sm font-semibold text-foreground">
            Saved Q&amp;A Bank
          </h3>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Store reusable answers to common application questions. Sensitive or EEO questions are blocked automatically.
          </p>
        </div>

        <form onSubmit={handleSaveQa} className="grid grid-cols-1 gap-3 sm:grid-cols-5">
          <div className="sm:col-span-2">
            <Input
              placeholder="Question (e.g. Are you willing to relocate?)"
              value={qaQuestion}
              onChange={(e) => setQaQuestion(e.target.value)}
            />
          </div>
          <div className="sm:col-span-2">
            <Input
              placeholder="Answer (e.g. Yes, open to relocation)"
              value={qaAnswer}
              onChange={(e) => setQaAnswer(e.target.value)}
            />
          </div>
          <div className="flex gap-2">
            <Button
              type="submit"
              size="sm"
              className="w-full"
              disabled={savingQa || !qaQuestion.trim() || !qaAnswer.trim()}
            >
              {savingQa ? (
                <LoaderCircle className="mr-1.5 h-3.5 w-3.5 animate-spin" />
              ) : (
                <Plus className="mr-1.5 h-3.5 w-3.5" />
              )}
              {editingQaId ? "Update" : "Add"}
            </Button>
            {editingQaId && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => {
                  setEditingQaId(null);
                  setQaQuestion("");
                  setQaAnswer("");
                }}
              >
                Cancel
              </Button>
            )}
          </div>
        </form>

        {qaError && <p className="text-sm text-destructive">{qaError}</p>}

        {qaBank.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            No saved Q&amp;A entries yet.
          </p>
        ) : (
          <div className="divide-y divide-border rounded-lg border border-border">
            {qaBank.map((entry) => (
              <div
                key={entry.id}
                className="flex items-start justify-between gap-3 p-3 text-sm"
              >
                <div className="min-w-0 flex-1">
                  <p className="font-medium text-foreground">{entry.question}</p>
                  <p className="mt-0.5 text-muted-foreground">{entry.answer}</p>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    aria-label="Edit Q&A"
                    onClick={() => {
                      setEditingQaId(entry.id);
                      setQaQuestion(entry.question);
                      setQaAnswer(entry.answer);
                      setQaError("");
                    }}
                  >
                    <Pencil className="h-3.5 w-3.5" />
                  </Button>
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    aria-label="Delete Q&A"
                    disabled={deletingQaId === entry.id}
                    onClick={() => handleDeleteQa(entry.id)}
                  >
                    {deletingQaId === entry.id ? (
                      <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Trash2 className="h-3.5 w-3.5 text-destructive" />
                    )}
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
