export function isDesktopMode() {
  return (
    process.env.NEXT_PUBLIC_SIGNALRANK_MODE === "desktop" ||
    (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window)
  );
}

/**
 * Returns true only when executing inside the native Tauri desktop webview.
 * Web and browser-hosted desktop-web sessions return false so links render as
 * real `<a href target="_blank" rel="noopener noreferrer">` elements.
 */
export function isDesktopRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

async function tauriInvoke<T>(command: string, args: Record<string, unknown>) {
  const { invoke, isTauri } = await import("@tauri-apps/api/core");
  if (!isTauri()) return { handled: false as const, value: null };
  return { handled: true as const, value: await invoke<T>(command, args) };
}

export function normalizeExternalUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl) return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || ["nan", "none", "null"].includes(trimmed.toLowerCase())) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (!["http:", "https:"].includes(parsed.protocol)) {
      return null;
    }
    if (parsed.protocol === "http:") {
      parsed.protocol = "https:";
    }
    return parsed.href;
  } catch {
    return null;
  }
}

export function getSafeExternalUrl(rawUrl: string | null | undefined): string | null {
  return normalizeExternalUrl(rawUrl);
}

export async function openExternal(url: string) {
  const safeUrl = normalizeExternalUrl(url);
  if (!safeUrl) {
    throw new Error("This role does not have a secure link we can open.");
  }
  if (isDesktopRuntime()) {
    const result = await tauriInvoke<void>("open_external", { url: safeUrl });
    if (result.handled) return;
  }
  // Per the HTML spec, window.open returns null when `noopener` is set even on success.
  window.open(safeUrl, "_blank", "noopener,noreferrer");
}

export const openExternalUrl = openExternal;

export async function saveDownload(blob: Blob, filename: string) {
  if (isDesktopRuntime()) {
    const data = Array.from(new Uint8Array(await blob.arrayBuffer()));
    const result = await tauriInvoke<boolean>("save_download", { filename, data });
    if (result.handled) return result.value;
  }
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
  return true;
}
