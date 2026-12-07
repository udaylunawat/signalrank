import { EXTENSION_VERSION } from "./shared/protocol";

window.addEventListener("message", (event: MessageEvent) => {
  if (event.source !== window) return;
  const data = event.data;
  if (!data || typeof data !== "object" || data.source !== "signalrank-web") return;

  const targetOrigin = window.location.origin;

  if (data.type === "SIGNALRANK_EXTENSION_PING") {
    window.postMessage(
      {
        source: "signalrank-extension",
        type: "SIGNALRANK_EXTENSION_PONG",
        version: EXTENSION_VERSION
      },
      targetOrigin
    );
    return;
  }

  if (data.type === "SIGNALRANK_PAIR_CODE") {
    const code = typeof data.code === "string" ? data.code : "";
    const apiBaseUrl = typeof data.apiBaseUrl === "string" ? data.apiBaseUrl : targetOrigin;

    chrome.runtime.sendMessage(
      { type: "EXCHANGE_PAIR_CODE", code, apiBaseUrl, appBaseUrl: targetOrigin },
      (response?: { ok?: boolean; error?: string; serverMode?: string; tokenPrefix?: string }) => {
        window.postMessage(
          {
            source: "signalrank-extension",
            type: "SIGNALRANK_PAIR_RESULT",
            ok: Boolean(response?.ok),
            error: response?.error,
            serverMode: response?.serverMode,
            tokenPrefix: response?.tokenPrefix
          },
          targetOrigin
        );
      }
    );
    return;
  }

  if (data.type === "SIGNALRANK_EXTENSION_REVOKE") {
    chrome.runtime.sendMessage({ type: "REVOKE_LOCAL" }, () => {
      window.postMessage(
        {
          source: "signalrank-extension",
          type: "SIGNALRANK_EXTENSION_REVOKED",
          ok: true
        },
        targetOrigin
      );
    });
  }
});
