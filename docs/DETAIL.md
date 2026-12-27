# Session Title Regen

Adds a **Regenerate session title** item to the right-click menu of every session row in the sidebar.

## Requirements and dependencies

- **DSH version**: `engines.dsh` is `^0.3.0-rc.5`; the plugin targets DSH 0.3.0+'s session-title topology and will not load on 0.2.x or 0.4.x.
- **Model providers**: titling uses your configured routes; the plugin adds no models. The Apple on-device route needs Apple's `fm` tool (the plugin manages `fm serve` on demand for the local port-1976 route).
- **Full-conversation titling** (optional): default titling uses the built-in first-prompt provider (first message only). To follow the whole conversation, enable the all-prompts provider (`@deepseek-ai/dsh-session-title-all-prompts-llm`, via `dsh-experimental-session-titles-bundle`); use the DSH-matched bundle version (0.3.0-rc.5 ships a compatible one).

## Usage

- Right-click a session in the sidebar and choose **Regenerate session title**, or type `/session-title-regen` in the command palette.
- The title is regenerated from the session's messages. A manually-set (pinned) title is unpinned. Whether the title keeps following the conversation depends on the active provider: the built-in first-prompt provider uses the first message only; an all-prompts provider updates it as the conversation grows.
- To keep a title unchanged, rename it manually — a manual rename pins the title until the next regeneration.

## Limitations

- DSH's base bundle ships a first-prompt title provider (`session-title-llm`), so titling works out of the box; conversation-following titles can be added via the experimental all-prompts bundle. With no LLM provider at all, the built-in fallback derives the title from the session's first message.
- LLM-based title providers enforce an input-size limit (`maxInputBytes`, 4096 bytes by default): when the framed input exceeds it, generation fails — the error is logged to the console and the title stays unchanged. Raise it via an `- id: session-title-llm` override in the profile's `cordis.patch.yml` (or the all-prompts bundle's `optional-session-title-all-prompts` row); note the override replaces the whole config row (no deep merge), so restate every field.
- Subagent-owned sessions are not supported.
- Sessions without any messages are left unchanged.

## Budget-aware titling (context-window overflow)

A title route with a small **context window** (e.g. the Apple on-device model, 4096 tokens) rejects a long framed conversation with a hard error — `HTTP 500: transcript exceeded the model's context size` — and the title is left unchanged. This is distinct from the provider's `maxInputBytes` byte cap above: `maxInputBytes` rejects before the request is sent, while the context window is enforced by the model endpoint.

This plugin runs an always-on `llm/stream` interceptor. When a title request's framed conversation exceeds the route's window, it trims the conversation JSON to fit — keeping the first message plus the most recent ones that fit within the window minus a token reserve for the system instruction and output. The window is read from your provider configuration (`models[].contextWindow`); routes with a large window, or an unknown window, pass through untouched. The interceptor never rewrites non-title requests and steps aside on any unexpected shape or error, so it cannot break titling or the agent loop. It also strips `<title>`/`</title>` wrapper tokens that some models (e.g. Qwen) emit around the title, so stored titles stay clean.

## Apple on-device model

`/session-title-ondevice` detects Apple's `fm` tool and probes the local `fm serve` endpoint (`/health`), reporting `fmFound`, `healthy`, `port` (optional argument, default 1976), and an approximate `window`. To route titles to the on-device model, register it as a provider in your profile and pin the title route — see the README's "Using the Apple on-device model for titles". The `fm serve` server itself is managed by the plugin (v0.0.3): when a title request targets the local port-1976 route, the plugin probes and starts it on demand and waits for it to become healthy — no manual start, no launchd, no system changes; it lives as long as DSH and is restarted on the next title request if it stops, and only the default port is managed so unrelated local routes are never handed an fm server. The interactive title-model selection page is available on the plugin's settings panel (see the README's "Title model selection").
