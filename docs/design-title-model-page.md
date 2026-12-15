# Design: title model selection page + Apple on-device route

Status: v0.0.5 (2026-12-14). **v0.2 shipped the `llm/stream` budget-aware interceptor and
`/session-title-ondevice`; v0.3 added on-demand `fm serve` hosting; v0.0.5 ships the
model-selection page (WP2) plus two field-test fixes (see "Field-test fixes" below).** The
earlier session-context blocker — the global
`plugins.bundle.config` panel has no `sessionId`, while `ctx.remote.commands.execute`
requires one — is resolved by a **bridge channel**: the plugin registers `webServer` HTTP
routes (`/api/dsh-session-title-regen/*`) that the client reaches via `fetch`, and the host
persists the selection with `configEditor.edit()` on the title config entry. Neither needs a
session. The page populates its picker from the live model catalog
(`ctx.remote.models.catalog()`), and the interceptor reroutes title requests to the chosen
model so the choice applies to automatic and manual titling alike. Earlier decisions stand:
overflow solved by **budget-aware reframing** via `llm/stream`; fm serve managed by
**detection + on-demand hosting**.

## Verified mechanisms (evidence-backed)

1. `ctx.sessionTitle` contract: `get`, `rename`, `refresh(session, signal?)`, `register(provider)`.
   `refresh()` takes **no route parameter** → the title route is decided by the title bundle
   config (`provider`/`model` pair override) or the session's logged request header.
   [Source: Inspect host Service catalog, `sessionTitle`.]
2. **Single provider registration**: a second `register()` on the service throws.
   [Source: dsh-session-title-llm README.] → budget-awareness avoids provider swap (see 11).
3. Stock all-prompts config fields: `targetWords`, `targetCjkCharacters`, `maxInputBytes`,
   `maxOutputTokens`, `timeoutMs`, `provider`/`model`. **No trim/keep-last field**
   [Source: dsh-session-title-all-prompts-llm README] → budget-awareness needs our own logic.
4. Executor contract: prepared input over `maxInputBytes` is **rejected, not truncated**;
   operational errors reject and the prior title is kept; only `refresh()` retries.
   [Source: dsh-session-title-llm README.]
5. **configEditor is host-only** (`entries()`, `configuration()`, `edit()` — no `@Remote`).
   `edit(entry, change(current, inherited))` writes a profile patch override via the Loader.
   `entries()` filters loader rows whose parent fiber entry id is `include`; the live Config
   directory shows base-inserted entries as `include:<id>` → title entries are editable.
   [Source: Inspect host Service catalog `configEditor`; dsh-config-editor src; Config.listConfigs.]
6. **`llm/stream` is a hookable waterfall**: `@mode waterfall 'llm/stream'(this: LlmRuntime,
   options: GenerateOptions, next: () => AsyncIterable<StreamChunk>)`, dispatched via
   `ctx.waterfall(this, 'llm/stream', options, …)`. A listener rewrites `options` then `next()`.
   [Source: dsh-llm src/index.ts L74-76, L1193-1195; lib/index.js L2508.]
7. **GenerateOptions**: `{provider, model, reasoningEffort?, messages: RequestMessage[],
   system?, tools?, …}`. `LlmRequestPurposeMap` is empty → no purpose tag; detection uses
   `options.system` + message shape. `llm.resolveModelInfo(provider, model)` discloses
   `contextWindow?`. [Source: dsh-llm src/types.ts.]
8. **Client slots** (proven registrations from shipped bundles):
   - `plugins.bundle.config` (keyed by package name): `ctx.slots.inject(name, () =>
     ctx.slots.register({name, key, locale, inject: () => actions}, Component))` — renders the
     bundle's config panel on its page. Used by dsh-cua, cot-translation, voice-input.
   - `plugins.bundle.activation` (keyed): setup/activation prompt (cua PermissionSetup, voice
     VoiceSetupPrompt) — seat for on-device fm setup guidance.
   - `settings.section` (list, meta `{id, order, label}`): "one settings page per list entry" —
     **no shipped plugin example**; reserved for v2 pending runtime verification.
   - `sidebar.workspaces.session.menu.item`: already used by this plugin.
   [Source: Inspect client Slots; dsh-cua / voice-input lib/client.js.]
9. **Client→host channel**: `ctx.remote.commands.execute(sessionId, line, attachments)` is proven
   in this plugin. `CommandInvocation.rawInput` = "exact text following the registered command
   name" → args travel as JSON in the command line. `@Remote` host services (cua `cuaAccess`,
   voice `speech`) are typert-generator artifacts — too heavy for this single-file plugin.
   [Source: dsh-commands src/index.ts CommandInvocation; dsh-cua lib/typert.host.js.]
10. Apple on-device facts measured on this Mac (macOS 27.3, M1 Max, 32 GB):
    - `fm serve` (/usr/bin/fm): OpenAI-compatible `/health`, `/v1/models`,
      `/v1/chat/completions`. Models: `system` (on-device), `pcc` (needs Terminal context),
      custom via `--model-provider`.
    - Window: **4096 tokens** (M1/M2 or macOS 26); macOS 27 + M3+ + 12 GB+ = 8192.
      [Source: Apple TN3193; apfel README.]
    - CJK ratio measured: **0.656 tokens/char** (4800 chars = 3151; 12800 = 8401).
    - **Overflow = hard error**: 8401 tokens → HTTP 500 `The session's transcript exceeded the
      model's context size.` No truncation. In-window completes (~3 s for 3151 tokens).
11. Stock defaults (dsh-base cordis.patch.yml): `session-title
    {fallbackMaxWords:5, fallbackMaxBytes:40, maxTitleBytes:80}`; title LLM
    `{maxInputBytes:4096, maxOutputTokens:4096, timeoutMs:60000}`.
12. **`dsh-experimental-session-titles-bundle`**: official "Conversation-following titles"
    bundle (ships off, enable in Plugins, replaces first-prompt provider) — precedent for
    provider management, but we do not swap providers (interceptor instead).

## Settled decisions

- **Carrier (primary)** — SHIPPED in v0.0.5: the `plugins.bundle.config` panel renders a
  model selector; the client reaches the host through a `webServer` bridge (HTTP routes +
  `fetch`), and the host persists the selection with `configEditor.edit()` on the title
  config entry — no session context required. `settings.section` dedicated nav page remains
  unused.
- **On-device setup guidance**: `plugins.bundle.activation` slot (or panel section) shows
  install / `fm serve` steps when `fm` is absent.
- **Client→host channel**: host commands; args as JSON in `invocation.rawInput`; results as
  JSON in `CommandExecution.text`. No `@Remote` service (typert generator too heavy).
- **Budget-awareness**: `llm/stream` interceptor (no provider swap; mutual exclusion dissolved).
- **fm management**: detect + guide (v1); auto-hosting deferred.

## Work packages

### WP0 Carrier & channel verification — DONE
Resolved from shipped-bundle evidence (items 8, 9 above): `plugins.bundle.config` +
`inject: () => actions` + command-`rawInput` JSON channel. `configEditor` host-only → pin is a
host command. `settings.section` has no shipped plugin example → v2.

### WP1 Host core (index.js) — DONE in v0.2 (interceptor + on-device detection)
Shipped: the `llm/stream` interceptor (detect via the framed-conversation prefix → resolve the
window from provider config `models[].contextWindow` → trim the conversation JSON keeping first
+ most recent within budget → rewrite `options.messages` in place → `next()`; step aside on any
error or unknown window) and `/session-title-ondevice` (optional port arg, `fm` detection +
`/health` probe). `/session-title-models` and `/session-title-model-set` were **removed** — they
were the deferred page's data API and would be dead code without it; route pinning is manual
config (documented) until the page ships. No formal config schema: budget-awareness is always-on
and the window comes from provider config. Original plan below, kept for reference.

- **Config schema**: `budgetMode` (bool, default true), `onDevice {enabled, baseURL, port,
  contextWindow}`, `windowOverride` (number?).
- **`llm/stream` interceptor** (`ctx.on('llm/stream', (rt, options, next) => …)`):
  detect title request (`options.system` title marker + single-user-JSON message shape);
  resolve window (`llm.resolveModelInfo().contextWindow`, on-device chip/OS rule, or
  `windowOverride`); large window → pass through untouched; over window → trim messages JSON
  (keep first + most recent within budget via `tokenMeter.estimateMessage` + margin), rewrite
  `options.messages`, `next()`; any error → step aside (no rewrite).
- **Host commands** (JSON in `rawInput`, JSON result in `text`):
  - `/session-title-models` → route options (providers/models + on-device row + current pin).
  - `/session-title-model-set <json>` → `configEditor.edit()` pin `provider`/`model` on the
    active title entry; write budget/on-device config.
  - `/session-title-ondevice` → `subprocess.resolveExecutable('fm')` + `/health` probe + window.
- Existing `/session-title-regen` command unchanged.

### WP2 Client page (client.js) — SHIPPED in v0.0.5
The session-context blocker is dissolved by the bridge channel: the client registers the
`plugins.bundle.config` panel and reaches the host through `webServer` HTTP routes (`fetch`),
not the session-scoped command channel. The host writes the selection with
`configEditor.edit()` on the title config entry and the interceptor reroutes title requests
to it. Shipped scope: a model picker populated from `ctx.remote.models.catalog()`, save via
the bridge, and locale zh/en. Original plan below, kept for reference.

- `plugins.bundle.config` registration (`key: 'dsh-session-title-regen'`, `inject: () => actions`,
  Component): current route, route picker, on-device row + guidance, budget toggle, window
  override, save → `actions.setSelection()` via command.
- `plugins.bundle.activation` (optional): on-device setup guidance when fm absent.
- Sidebar menu: add "Title model…" row → opens the bundle page / overlay.
- locale zh/en.

### WP3 Docs & version — DONE in v0.2
README + this design doc updated to the shipped scope (interceptor + on-device detection;
manual route config; page deferred). version 0.0.2. npm/marketplace separate.

- README, docs/DETAIL(.zh).md, this design doc → implemented; document config fields + commands.
- version 0.0.2; commit docs with code. npm/marketplace separate (next day).

## Public surface changes (v0.2)
- No new config fields (budget-awareness is always-on; the window is read from provider config).
- New host command: `/session-title-ondevice` (optional port arg). Existing `/session-title-regen` unchanged.
- No client slot changes in v0.2 (the `plugins.bundle.config` / `plugins.bundle.activation` /
  sidebar "Title model…" registrations are deferred with WP2).
- New behavior: an always-on `llm/stream` interceptor trims over-window title requests in place.

## Edge cases & failure modes
- fm absent → guidance card; port busy → probe-failure message.
- Window unknown → pass through + warn log (no risky trim).
- Detection miss (non-title request) → pass through; agent-loop/tool requests never rewritten.
- configEditor refuses a base entry (resolved, but keep fallback: emit a manual config snippet).
- Interceptor never breaks streaming: non-title and rewrite failures forward unchanged.
- Concurrent edits serialized by configEditor; pinned (`source: user`) titles stay pinned.
- Budget off + over window → 500 → prior title kept + warn (observable fallback).

## Test & acceptance matrix (after Desktop restart)
1. Strata unreachable + on-device pin: small session titles via fm.
2. Over-window session: budget on → trimmed success; budget off → 500 → prior title kept + warn.
3. Large-window route (contextWindow 262144) → pass through, no rewrite.
4. Agent-loop / tool requests → never rewritten (request log unchanged).
5. Page enumeration + save round-trip (pin written to the active title entry).
6. fm absent → guidance path.
- Log assertions: `session/title-llm-request` shows trimmed input; on-device hits `127.0.0.1` fm.

## Field-test fixes (2026-12-14/15, v0.0.5)

Field-test fixes below: Bugs 1–2 surfaced during on-device verification of the settings card;
Bug 3 (title markup) surfaced during title-model testing. All three are fixed in the same
v0.0.5 cut. An on-device `system`-model 503 proved environmental (note after Bug 3).

### Bug 1 — raw keys on the card (locale zombie dictionary)

Symptom: the card and menu rendered raw keys such as `titleModel` instead of localized text.

Root cause: a pre-fix activation cycle (commit 6498080) registered the dictionaries with
`ctx.locale.register(NS, 'zh'|'en', {regenerateTitle})` and **no disposer**, so a zombie
occupant survived fiber teardown under the base namespace `sessionTitleRegen` (the locale
service stores entries by reference, exposes no remove API, and its disposer only deletes on
identity — dsh-client-locale `src/client/index.ts`). The current code tolerated a duplicate
(ns, locale) by keeping the stale occupant in place, but that occupant only carried
`regenerateTitle`; once the dictionaries gained the `titleModel*` keys the assumption "identical
content kept in place" broke and the new keys fell through to raw-key fallback.

Fix: the namespace is now **derived from the dictionary content** — `NS =
sessionTitleRegen@<FNV-1a hash of JSON.stringify(dictionaries)>`. Identical content always maps
to the same namespace (so the duplicate tolerance is sound and remains only as a safety net for
a same-content re-registration that outran its disposer), and any content change yields a fresh
namespace, so a re-activation with changed text self-heals without a page reload. The legacy
zombie under base `sessionTitleRegen` no longer collides with the content-derived namespace, so
the plugin activates with fresh content directly. Slot spec `locale: NS` and `ctx.locale.bind(NS)`
accept any namespace string at runtime (untyped namespace, verified live).

### Bug 2 — "not found" JSON parse error on the card (bridge route timing)

Symptom: the card's initial `describe` fetch failed with
`Unexpected token 'o', "not found" is not valid JSON`.

Root cause: the URL construction was **not** the problem. The GUI's own transport resolves
channels against `document.baseURI` by stripping the leading slash (`new URL(path.slice(1),
document.baseURI)` — dsh-client-connection `src/client/socket.ts` L61-63), the same relative
convention the card uses; and `document.baseURI` is the deployment root here (a subpath base
would fall through to the SPA resource route and answer POST with an empty 405, not "not
found"). The plain-text `not found` body comes from the shared `/api` channel handler
(dsh-client-connection `createSharedFetchHandler`): the request passed auth and reached the
`/api` prefix, but the **exact route was not registered at that moment** — a transient race in
the host reload window (between disposing the old plugin and registering the new one, or a page
loaded before the bridge code existed). The card had no retry, so it stayed stuck on the error.
Evidence the failure was transient: the diagnostic log shows an isolated
`writeTitleSelection: title model set to omlx/qwen` at 10:41:19 with no test-cluster
`registerBridge` lines around it — a real-host GUI save that succeeded once the route was
registered.

Fix: the `describe` fetch now checks `res.ok` before `json()` (clear HTTP-status errors instead
of JSON-parse errors) and retries with backoff (up to 3 attempts, 600/1200/1800 ms) for 404,
5xx, and network errors only — definitive 400/401/403/405 responses fail immediately. A retry
button in the error state re-runs the load sequence for persistent failures. `BRIDGE` stays a
relative path (matches the host transport convention; a leading slash would drop a deployment
prefix). The `select` fetch also checks `res.ok` but does not retry (the route is necessarily
registered by the time a save is possible).

### Bug 3 — title stored wrapped in `<title>` tags (model output markup)

Symptom: with the strata route (local Qwen, `local-strata/qwen4-35b-a3b-ud-iq4_xs`), generated
titles were stored wrapped in markup — e.g. `<title>DSH会话标题重命名插件开发与调试</title>`.

Root cause: the model wraps its title in `<title>…</title>` (a common Qwen output habit). DSH's
title extraction (`titleFromResponse`) takes the assembled text blocks as-is, and the normalizer
(`cleanTitleText` in `dsh-session-title/src/normalize.ts`) strips only control / OSC / ESC /
directional characters and collapses whitespace — it removes no HTML tags — so the tagged text is
stored verbatim. The pollution then feeds back: the diagnostic log shows the next request's
`currentTitle` already carrying `<title>…</title>`, sent to the model again.

Fix: the interceptor strips `<title>`/`</title>` wrapper tokens from title-request output at one
chokepoint covering every title path (rebuilt, on-device pass-through, plain pass-through), and
cleans `currentTitle` when framing so the model receives clean input. Stripping is token-level (the
tags are removed wherever they appear, not paired as open/close), so it is robust across
stream-chunk boundaries; titles are short, so downstream `BlockAssembler` accumulation is
unaffected. Titles polluted by earlier runs self-heal on the next regeneration.

### Environmental finding — on-device `system` model 503 (no code change)

Symptom: selecting the on-device `system` title model errored with
`503 {"type":"service_unavailable",…,"message":"Model 'system' is unavailable: The model is not
available. Try again later."}`.

Root cause: environmental, not a plugin bug. The on-device Apple Foundation Model was
`modelNotReady` at the macOS level — fm `/health` and `fm models` reported `system` unavailable,
`fm respond` from the shell failed identically (so not a DSH-spawned-fm context issue), and the
Mac had not rebooted. Routing was correct throughout (`appleOnDevice/system` → port 1976).
Resolved by the user: the **Siri language** setting gates Apple-Intelligence on-device model
availability — once a supported Siri language is set, `system` becomes ready (`fm models` →
`✓ system (AFM 3 Core)`). `pcc` separately requires a real Terminal.app context, which a
DSH-spawned `fm serve` does not have.

## Assumptions & open risks
- Title-request detection heuristic is version-fragile; a miss degrades safely to pass-through.
- Window rule (4096/8192) from TN3193/apfel; page override backs off measured deviation.
- `fm serve` lifecycle: user-managed in v0.2; **auto-hosting shipped in v0.3** — the plugin probes and spawns `fm serve` on demand for the local port-1976 title route, waits for `/health`, and re-spawns if it stops (no launchd, no system changes).
- Windows/Linux have no `fm` → on-device path is macOS-only; plugin stays portable.
- `settings.section` dedicated page (v2) needs runtime verification of plugin-rendered content.