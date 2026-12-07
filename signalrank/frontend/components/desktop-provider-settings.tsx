"use client";

import { useEffect, useState } from "react";
import { Check, KeyRound, LoaderCircle, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ApiError, api } from "@/lib/api";
import { isDesktopMode } from "@/lib/desktop";
import { friendlyError } from "@/lib/ui-constants";
import type { DesktopStatus } from "@/types";

export default function DesktopProviderSettings({ token }: { token: string }) {
  const desktopMode = isDesktopMode();
  const [status, setStatus] = useState<DesktopStatus | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [loading, setLoading] = useState(desktopMode);
  const [saving, setSaving] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    if (!desktopMode || !token) return;
    let active = true;
    api.desktop
      .status(token)
      .then((nextStatus) => active && setStatus(nextStatus))
      .catch(() => active && setError("OpenRouter status could not be loaded."))
      .finally(() => active && setLoading(false));
    return () => {
      active = false;
    };
  }, [desktopMode, token]);

  if (!desktopMode) return null;

  async function saveKey(event: React.FormEvent) {
    event.preventDefault();
    if (!apiKey.trim()) return;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const response = await api.desktop.saveProviderKey(apiKey.trim(), token);
      const nextStatus = await api.desktop.status(token);
      setStatus(nextStatus);
      setApiKey("");
      setNotice(
        response.persistence === "credential_store"
          ? "OpenRouter key validated and saved securely."
          : "OpenRouter key validated for this session. The operating system credential store was unavailable, so you will need to enter it again after restarting.",
      );
    } catch (saveError) {
      setError(friendlyError(saveError, "API key validation").message);
    } finally {
      setSaving(false);
    }
  }

  async function removeKey() {
    setRemoving(true);
    setError("");
    setNotice("");
    try {
      await api.desktop.deleteProviderKey(token);
      setStatus((current) =>
        current ? { ...current, provider_configured: false } : current,
      );
      setNotice("OpenRouter key removed from the credential store.");
    } catch (removeError) {
      if (
        removeError instanceof ApiError &&
        [404, 405, 501].includes(removeError.status)
      ) {
        setNotice(
          "This desktop build cannot remove the key here. Replacing it remains supported.",
        );
      } else {
        setError("The OpenRouter key could not be removed.");
      }
    } finally {
      setRemoving(false);
    }
  }

  async function restoreKey() {
    setRestoring(true);
    setError("");
    setNotice("");
    try {
      await api.desktop.restoreProviderKey(token);
      setStatus((current) =>
        current ? { ...current, provider_configured: true } : current,
      );
      setNotice("Saved OpenRouter key unlocked for this session.");
    } catch (restoreError) {
      setError(friendlyError(restoreError, "saved key").message);
    } finally {
      setRestoring(false);
    }
  }

  return (
    <section className="surface-panel p-5 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <KeyRound className="size-4 text-primary" />
            <h2 className="font-semibold tracking-[-0.02em]">Local OpenRouter</h2>
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            The key is validated by the local backend and stored in your operating
            system credential store, never in the SignalRank database.
          </p>
        </div>
        <span className="rounded-full bg-muted px-2.5 py-1 text-[11px] font-medium text-muted-foreground">
          {loading
            ? "Checking…"
            : status?.provider_configured
              ? "Configured"
              : "Not configured"}
        </span>
      </div>

      <form onSubmit={saveKey} className="mt-5 max-w-2xl">
        <Label htmlFor="settings-openrouter-key">
          {status?.provider_configured ? "Replace API key" : "OpenRouter API key"}
        </Label>
        <div className="mt-2 flex flex-col gap-2 sm:flex-row">
          <Input
            id="settings-openrouter-key"
            type="password"
            autoComplete="off"
            value={apiKey}
            onChange={(event) => setApiKey(event.target.value)}
            placeholder="sk-or-v1-…"
            className="h-10 rounded-xl bg-background"
          />
          <Button
            type="submit"
            className="rounded-xl"
            disabled={saving || !apiKey.trim()}
          >
            {saving ? (
              <LoaderCircle className="animate-spin" data-icon="inline-start" />
            ) : (
              <Check data-icon="inline-start" />
            )}
            {saving ? "Validating…" : "Validate and save"}
          </Button>
        </div>
      </form>

      {!status?.provider_configured && !loading && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="mt-3 rounded-xl text-muted-foreground"
          onClick={() => void restoreKey()}
          disabled={restoring}
        >
          {restoring ? (
            <LoaderCircle className="animate-spin" data-icon="inline-start" />
          ) : (
            <KeyRound data-icon="inline-start" />
          )}
          {restoring ? "Unlocking saved key…" : "Use saved key"}
        </Button>
      )}

      {status?.provider_configured && !confirmingRemove && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="mt-3 rounded-xl text-muted-foreground"
          onClick={() => setConfirmingRemove(true)}
          disabled={removing}
        >
          <Trash2 data-icon="inline-start" />
          Remove saved key
        </Button>
      )}

      {status?.provider_configured && confirmingRemove && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-danger-border bg-danger-bg px-4 py-3 text-sm text-danger-fg">
          <span>Remove key? AI extraction and tailoring will stop working.</span>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="rounded-xl"
              onClick={() => setConfirmingRemove(false)}
              disabled={removing}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              className="rounded-xl"
              onClick={() => {
                setConfirmingRemove(false);
                void removeKey();
              }}
              disabled={removing}
            >
              {removing ? (
                <LoaderCircle className="animate-spin" data-icon="inline-start" />
              ) : (
                <Trash2 data-icon="inline-start" />
              )}
              {removing ? "Removing…" : "Remove key"}
            </Button>
          </div>
        </div>
      )}

      {notice && <p role="status" className="mt-3 text-sm text-success-fg">{notice}</p>}
      {error && <p role="alert" className="mt-3 text-sm text-destructive">{error}</p>}
    </section>
  );
}
