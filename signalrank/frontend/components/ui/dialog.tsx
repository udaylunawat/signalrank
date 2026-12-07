"use client";

import * as React from "react";
import { Dialog as BaseDialog } from "@base-ui/react/dialog";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";

const Dialog = BaseDialog.Root;
const DialogTrigger = BaseDialog.Trigger;
const DialogPortal = BaseDialog.Portal;
const DialogClose = BaseDialog.Close;

function DialogBackdrop({
  className,
  ...props
}: React.ComponentProps<typeof BaseDialog.Backdrop>) {
  return (
    <BaseDialog.Backdrop
      data-slot="dialog-backdrop"
      className={cn(
        "fixed inset-0 z-[100] bg-slate-950/50 backdrop-blur-sm transition-opacity data-[ending-style]:opacity-0 data-[starting-style]:opacity-0",
        className,
      )}
      {...props}
    />
  );
}

export interface DialogContentProps
  extends React.ComponentProps<typeof BaseDialog.Popup> {
  variant?: "modal" | "sheet";
  showCloseButton?: boolean;
  closeLabel?: string;
}

function DialogContent({
  className,
  children,
  variant = "modal",
  showCloseButton = true,
  closeLabel = "Close dialog",
  ...props
}: DialogContentProps) {
  return (
    <BaseDialog.Portal>
      <DialogBackdrop />
      <BaseDialog.Viewport
        className={cn(
          "fixed inset-0 z-[101] flex",
          variant === "sheet"
            ? "items-end justify-center sm:items-center sm:p-4"
            : "items-center justify-center p-4",
        )}
      >
        <BaseDialog.Popup
          data-slot="dialog-content"
          className={cn(
            "relative z-[102] w-full overflow-y-auto border border-border bg-background text-foreground shadow-2xl outline-none transition-all data-[ending-style]:opacity-0 data-[starting-style]:opacity-0",
            variant === "sheet"
              ? "max-h-[88vh] rounded-t-2xl p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] data-[ending-style]:translate-y-4 data-[starting-style]:translate-y-4 sm:max-h-[90vh] sm:max-w-2xl sm:rounded-2xl sm:p-6"
              : "max-h-[90vh] max-w-2xl rounded-2xl p-5 data-[ending-style]:scale-95 data-[starting-style]:scale-95 sm:p-6",
            className,
          )}
          {...props}
        >
          {showCloseButton && (
            <BaseDialog.Close
              aria-label={closeLabel}
              className="absolute right-4 top-4 inline-flex size-8 items-center justify-center rounded-xl text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
            >
              <X className="size-4" aria-hidden="true" />
            </BaseDialog.Close>
          )}
          {children}
        </BaseDialog.Popup>
      </BaseDialog.Viewport>
    </BaseDialog.Portal>
  );
}

function DialogHeader({
  className,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-header"
      className={cn("pr-10", className)}
      {...props}
    />
  );
}

function DialogTitle({
  className,
  ...props
}: React.ComponentProps<typeof BaseDialog.Title>) {
  return (
    <BaseDialog.Title
      data-slot="dialog-title"
      className={cn(
        "text-lg font-semibold tracking-[-0.02em] text-foreground",
        className,
      )}
      {...props}
    />
  );
}

function DialogDescription({
  className,
  ...props
}: React.ComponentProps<typeof BaseDialog.Description>) {
  return (
    <BaseDialog.Description
      data-slot="dialog-description"
      className={cn("mt-1 text-sm text-muted-foreground", className)}
      {...props}
    />
  );
}

function DialogFooter({
  className,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-footer"
      className={cn("mt-5 flex flex-wrap items-center justify-end gap-2", className)}
      {...props}
    />
  );
}

export {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPortal,
  DialogTitle,
  DialogTrigger,
};
