from llm.openrouter import OpenRouterClient

from api.config import settings

_client: OpenRouterClient | None = None


def get_llm_client() -> OpenRouterClient:
    global _client
    api_key = (settings.openrouter_api_key or "").strip()
    if not api_key and getattr(settings, "signalrank_mode", None) == "desktop":
        from api.routes.desktop import load_openrouter_key

        api_key = (load_openrouter_key() or "").strip()
    if _client is None:
        _client = OpenRouterClient(api_key=api_key)
    elif _client.api_key != api_key:
        _client.api_key = api_key
        _client.models = ["openrouter/free"]
        _client.last_error = None
        _client.last_metadata = None
        _client.last_model = None
    return _client
