# Design: title model selection page + Apple on-device route

Status: v0.4 (2026-12-12). **v0.2 ships the `llm/stream` budget-aware interceptor and
`/session-title-ondevice`; the model-selection page (WP2) is DEFERRED.** Implementation
found the global `plugins.bundle.config` panel has no session context, while the command
channel (`ctx.remote.commands.execute`) requires a valid `sessionId` — the host resolves
`agent.session` to record command lifecycle, so a global panel cannot use it. The
session-independent channels are `ctx.remote.settings` (namespace-based; whether the title
config is an exposed/writable namespace is unconfirmed) or `@Remote` services (typert
generator, heavy — breaks the single-file constraint). The user chose to defer the page and
document manual route configuration. Earlier decisions stand: overflow solved by
**budget-aware reframing** via `llm/stream`; fm serve managed by **detection + guidance**.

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

- **Carrier (primary)** — DEFERRED to a future version (v0.4): the `plugins.bundle.config`
  panel is the intended carrier but is blocked by the session-context/channel conflict above.
  v0.2 ships the interceptor + on-device detection without it; route selection is manual
  config for now. `settings.section` dedicated nav page also deferred (unproven for content).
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

### WP2 Client page (client.js) — DEFERRED (v0.4)
Blocked by the session-context/channel conflict (see Status): the global config panel has no
`sessionId`, so the command channel cannot reach it, and the session-independent alternatives
(`ctx.remote.settings` namespace, `@Remote`) are unconfirmed or heavy. Deferred to a future
version; revisit the carrier/channel then — candidates: a session-scoped trigger using the
proven command channel, or a settings-namespace/@Remote channel after runtime verification.
Original plan below, kept for reference.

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

## Assumptions & open risks
- Title-request detection heuristic is version-fragile; a miss degrades safely to pass-through.
- Window rule (4096/8192) from TN3193/apfel; page override backs off measured deviation.
- `fm serve` lifecycle: user-managed in v0.2; **auto-hosting shipped in v0.3** — the plugin probes and spawns `fm serve` on demand for the local port-1976 title route, waits for `/health`, and re-spawns if it stops (no launchd, no system changes).
- Windows/Linux have no `fm` → on-device path is macOS-only; plugin stays portable.
- `settings.section` dedicated page (v2) needs runtime verification of plugin-rendered content.