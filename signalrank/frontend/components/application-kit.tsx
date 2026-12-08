"use client";

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  Check,
  Copy,
  ExternalLink,
  FileDown,
  Loader2,
  Mail,
  Sparkles,
  Square,
} from "lucide-react";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { ErrorBanner } from "@/components/ui/error-banner";
import { Input } from "@/components/ui/input";
import { useToast } from "@/components/ui/toast";
import { api } from "@/lib/api";
import {
  getEffectiveLowMemoryMode,
  getExternalLinkProps,
  getSafeExternalUrl,
  isDesktopRuntime,
  openExternalUrl,
  saveDownload,
  subscribeLowMemoryMode,
} from "@/lib/desktop";
import {
  formatElapsed,
  friendlyError,
  type FriendlyErrorResult,
} from "@/lib/ui-constants";
import { cn } from "@/lib/utils";

export interface ApplicationKitTarget {
  jobId: string;
  title: string;
  company: string;
}

const RESUME_STAGES = [
  { minSec: 0, label: "Reading job description" },
  { minSec: 6, label: "Tailoring bullets" },
  { minSec: 20, label: "Rendering PDF" },
] as const;

function currentResumeStage(elapsedSec: number, downloading: boolean): string {
  if (downloading) return "Rendering PDF";
  let label: string = RESUME_STAGES[0].label;
  for (const stage of RESUME_STAGES) {
    if (elapsedSec >= stage.minSec) label = stage.label;
  }
  return label;
}

function gmailComposeUrl(subject: string, body: string) {
  const params = new URLSearchParams({ view: "cm", su: subject, body });
  return `https://mail.google.com/mail/?${params.toString()}`;
}

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === "AbortError") ||
    (err instanceof Error && err.name === "AbortError")
  );
}

export default function ApplicationKit({
  target,
  token,
  iconOnly = false,
  className,
}: {
  target: ApplicationKitTarget;
  token: string;
  iconOnly?: boolean;
  className?: string;
}) {
  const { toast } = useToast();
  const [open, setOpen] = useState(false);
  const [recipientName, setRecipientName] = useState("");
  const [template, setTemplate] = useState("classic");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");

  const [generatingResume, setGeneratingResume] = useState(false);
  const [downloadingResume, setDownloadingResume] = useState(false);
  const [resumeElapsed, setResumeElapsed] = useState(0);

  const [generatingEmail, setGeneratingEmail] = useState(false);
  const [emailElapsed, setEmailElapsed] = useState(0);

  const [copied, setCopied] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState<FriendlyErrorResult | null>(null);
  const [lastFailedAction, setLastFailedAction] = useState<
    "resume" | "email" | null
  >(null);

  const resumeAbortRef = useRef<AbortController | null>(null);
  const emailAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!generatingResume) {
      setResumeElapsed(0);
      return;
    }
    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      setResumeElapsed(Math.floor((Date.now() - startedAt) / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [generatingResume]);

  useEffect(() => {
    if (!generatingEmail) {
      setEmailElapsed(0);
      return;
    }
    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      setEmailElapsed(Math.floor((Date.now() - startedAt) / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [generatingEmail]);

  useEffect(() => {
    return () => {
      resumeAbortRef.current?.abort();
      emailAbortRef.current?.abort();
    };
  }, []);

  async function generateResume() {
    if (!token || generatingResume) return;
    resumeAbortRef.current?.abort();
    const controller = new AbortController();
    resumeAbortRef.current = controller;

    setGeneratingResume(true);
    setDownloadingResume(false);
    setError(null);
    setLastFailedAction(null);
    setNotice("");

    try {
      await api.resume.tailor(
        token,
        { job_id: target.jobId, template },
        { signal: controller.signal },
      );
      setDownloadingResume(true);
      const download = await api.resume.download(token, target.jobId, {
        signal: controller.signal,
      });
      const saved = await saveDownload(download.blob, download.filename);
      const msg = saved
        ? `Tailored resume saved for ${target.title}.`
        : "Save cancelled.";
      setNotice(msg);
      if (saved) {
        toast({
          title: "Tailored resume ready",
          description: `${target.title} at ${target.company} saved as PDF.`,
          tone: "success",
        });
      }
    } catch (generationError) {
      if (isAbortError(generationError)) {
        setNotice("Resume tailoring cancelled.");
      } else {
        const parsed = friendlyError(
          generationError,
          "Couldn't generate tailored resume",
        );
        setError(parsed);
        setLastFailedAction("resume");
      }
    } finally {
      if (resumeAbortRef.current === controller) {
        resumeAbortRef.current = null;
      }
      setDownloadingResume(false);
      setGeneratingResume(false);
    }
  }

  function cancelResume() {
    resumeAbortRef.current?.abort();
  }

  async function generateEmail() {
    if (!token || generatingEmail) return;
    emailAbortRef.current?.abort();
    const controller = new AbortController();
    emailAbortRef.current = controller;

    setGeneratingEmail(true);
    setError(null);
    setLastFailedAction(null);
    setNotice("");

    try {
      const email = await api.resume.email(
        token,
        {
          job_id: target.jobId,
          recipient_name: recipientName.trim() || "Hiring team",
        },
        { signal: controller.signal },
      );
      setSubject(email.subject);
      setBody(email.body);
      setNotice("Outreach draft ready. Review it before sending.");
      toast({
        title: "Outreach email draft ready",
        description: `${target.title} at ${target.company}`,
        tone: "success",
      });
    } catch (generationError) {
      if (isAbortError(generationError)) {
        setNotice("Email draft generation cancelled.");
      } else {
        const parsed = friendlyError(
          generationError,
          "Couldn't generate outreach email",
        );
        setError(parsed);
        setLastFailedAction("email");
      }
    } finally {
      if (emailAbortRef.current === controller) {
        emailAbortRef.current = null;
      }
      setGeneratingEmail(false);
    }
  }

  function cancelEmail() {
    emailAbortRef.current?.abort();
  }

  async function copyEmail() {
    try {
      await navigator.clipboard.writeText(`Subject: ${subject}\n\n${body}`);
      setCopied(true);
      setError(null);
      toast({
        title: "Email draft copied",
        tone: "success",
        durationMs: 3000,
      });
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setError({
        message:
          "Clipboard access was unavailable. Select and copy the draft manually.",
      });
    }
  }

  const safeGmailUrl = useMemo(
    () =>
      subject && body
        ? getSafeExternalUrl(gmailComposeUrl(subject, body))
        : null,
    [body, subject],
  );

  const lowMemoryMode = useSyncExternalStore(
    subscribeLowMemoryMode,
    getEffectiveLowMemoryMode,
    () => false,
  );

  async function openGmailDesktop() {
    if (!safeGmailUrl) return;
    try {
      await openExternalUrl(safeGmailUrl, { reuseTab: lowMemoryMode });
      setError(null);
    } catch (openError) {
      setError(friendlyError(openError, "Couldn't open Gmail"));
    }
  }

  const triggerLabel = `Application kit for ${target.title} at ${target.company}`;
  const isWorking = generatingResume || generatingEmail;
  const resumeStageText = currentResumeStage(resumeElapsed, downloadingResume);

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger
        className={cn(
          buttonVariants({
            variant: "outline",
            size: iconOnly ? "icon-sm" : "sm",
          }),
          "rounded-xl",
          className,
        )}
        disabled={!token}
        aria-label={triggerLabel}
        title={triggerLabel}
      >
        {isWorking ? (
          <Loader2 className="animate-spin" aria-hidden="true" />
        ) : (
          <Sparkles aria-hidden="true" />
        )}
        {!iconOnly && (isWorking ? "Working…" : "Application kit")}
      </DialogTrigger>

      <DialogContent
        variant="modal"
        closeLabel={`Close application kit for ${target.title}`}
      >
        <DialogHeader>
          <p className="text-xs font-semibold uppercase tracking-[0.12em] text-link">
            Application kit
          </p>
          <DialogTitle className="mt-1 truncate">{target.title}</DialogTitle>
          <DialogDescription>{target.company}</DialogDescription>
        </DialogHeader>

        <div className="mt-5 grid gap-4 sm:grid-cols-2">
          <div className="flex flex-col rounded-xl border border-border bg-muted/30 p-4">
            <div className="flex items-center gap-2">
              <FileDown className="size-4 text-link" aria-hidden="true" />
              <h3 className="text-sm font-semibold text-foreground">
                Tailored resume
              </h3>
            </div>
            <p className="mt-1 text-xs leading-5 text-muted-foreground">
              Rewrites your saved resume for this role without inventing
              experience. Usually takes 20–60 seconds.
            </p>
            <label className="mt-4 block text-xs font-medium text-muted-foreground">
              Layout
              <select
                value={template}
                disabled={generatingResume}
                onChange={(event) => setTemplate(event.target.value)}
                className="mt-1 min-h-9 w-full rounded-xl border border-input bg-background px-2.5 py-1.5 text-sm leading-normal text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:opacity-50"
              >
                <option value="classic">Classic</option>
                <option value="modern">Modern</option>
                <option value="minimal">Minimal</option>
              </select>
            </label>

            {generatingResume ? (
              <div className="mt-4 space-y-2.5">
                <div
                  role="status"
                  aria-live="polite"
                  className="rounded-xl border border-border bg-card px-3 py-2 text-xs text-foreground"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 font-medium">
                      <Loader2
                        className="size-3.5 shrink-0 animate-spin"
                        aria-hidden="true"
                      />
                      {resumeStageText}…
                    </span>
                    <span className="font-mono text-muted-foreground tabular-nums">
                      {formatElapsed(resumeElapsed)}
                    </span>
                  </div>
                  <p className="mt-1 text-muted-foreground">
                    You can close this dialog — we&apos;ll notify you when your
                    PDF is ready.
                  </p>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="w-full"
                  onClick={cancelResume}
                >
                  <Square className="size-3" aria-hidden="true" />
                  Cancel
                </Button>
              </div>
            ) : (
              <Button
                type="button"
                className="mt-4 w-full"
                onClick={generateResume}
              >
                <FileDown aria-hidden="true" />
                Generate and save PDF
              </Button>
            )}
          </div>

          <div className="flex flex-col rounded-xl border border-border bg-muted/30 p-4">
            <div className="flex items-center gap-2">
              <Mail className="size-4 text-link" aria-hidden="true" />
              <h3 className="text-sm font-semibold text-foreground">
                Outreach email
              </h3>
            </div>
            <p className="mt-1 text-xs leading-5 text-muted-foreground">
              Creates a concise draft from your resume and this job description.
            </p>
            <label className="mt-4 block text-xs font-medium text-muted-foreground">
              Recipient name, optional
              <Input
                value={recipientName}
                disabled={generatingEmail}
                onChange={(event) => setRecipientName(event.target.value)}
                placeholder="Hiring manager or recruiter"
                className="mt-1 bg-background"
                maxLength={100}
              />
            </label>

            {generatingEmail ? (
              <div className="mt-4 space-y-2.5">
                <div
                  role="status"
                  aria-live="polite"
                  className="flex items-center justify-between gap-2 rounded-xl border border-border bg-card px-3 py-2 text-xs text-foreground"
                >
                  <span className="flex items-center gap-1.5 font-medium">
                    <Loader2
                      className="size-3.5 shrink-0 animate-spin"
                      aria-hidden="true"
                    />
                    Drafting outreach email…
                  </span>
                  <span className="font-mono text-muted-foreground tabular-nums">
                    {formatElapsed(emailElapsed)}
                  </span>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="w-full"
                  onClick={cancelEmail}
                >
                  <Square className="size-3" aria-hidden="true" />
                  Cancel
                </Button>
              </div>
            ) : (
              <Button
                type="button"
                variant="outline"
                className="mt-4 w-full"
                onClick={generateEmail}
              >
                <Sparkles aria-hidden="true" />
                Generate email
              </Button>
            )}
          </div>
        </div>

        {error && (
          <ErrorBanner
            className="mt-4"
            message={error.message}
            detail={error.detail}
            onRetry={
              lastFailedAction === "resume"
                ? generateResume
                : lastFailedAction === "email"
                  ? generateEmail
                  : undefined
            }
          />
        )}

        {notice && !error && (
          <div
            role="status"
            aria-live="polite"
            className="mt-4 rounded-xl border border-success-border bg-success-bg px-4 py-3 text-sm font-medium text-success-fg"
          >
            {notice}
          </div>
        )}

        {(subject || body) && (
          <div className="mt-5 rounded-xl border border-border bg-card/60 p-4">
            <label className="block text-xs font-medium text-muted-foreground">
              Subject
              <Input
                value={subject}
                onChange={(event) => setSubject(event.target.value)}
                className="mt-1"
              />
            </label>
            <label className="mt-3 block text-xs font-medium text-muted-foreground">
              Body
              <textarea
                value={body}
                onChange={(event) => setBody(event.target.value)}
                rows={8}
                className="mt-1 w-full resize-y rounded-xl border border-input bg-background px-3 py-2 text-sm leading-6 text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
              />
            </label>
            <div className="mt-3 flex flex-wrap gap-2">
              <Button
                type="button"
                variant="outline"
                onClick={copyEmail}
                disabled={!subject || !body}
              >
                {copied ? (
                  <Check aria-hidden="true" />
                ) : (
                  <Copy aria-hidden="true" />
                )}
                {copied ? "Copied" : "Copy email"}
              </Button>

              {safeGmailUrl && !isDesktopRuntime() ? (
                <a
                  href={safeGmailUrl}
                  {...getExternalLinkProps(lowMemoryMode)}
                  title={
                    lowMemoryMode
                      ? "Opens in single reusable tab (Low Memory Mode)"
                      : undefined
                  }
                  onClick={(event) => {
                    if (
                      lowMemoryMode &&
                      !event.metaKey &&
                      !event.ctrlKey &&
                      !event.shiftKey
                    ) {
                      event.preventDefault();
                      void openExternalUrl(safeGmailUrl, { reuseTab: true });
                    }
                  }}
                  className={cn(buttonVariants({ variant: "default" }))}
                  aria-label={`Open Gmail draft for ${target.title} at ${target.company}`}
                >
                  <ExternalLink aria-hidden="true" />
                  Open in Gmail
                </a>
              ) : (
                <Button
                  type="button"
                  onClick={openGmailDesktop}
                  disabled={!safeGmailUrl}
                  aria-label={`Open Gmail draft for ${target.title} at ${target.company}`}
                >
                  <ExternalLink aria-hidden="true" />
                  Open in Gmail
                </Button>
              )}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
