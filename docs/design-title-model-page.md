# Design: title model selection page + Apple on-device route

Status: draft v0.2 (2026-12-11). v0.1 superseded: budget-awareness moves from a
provider swap to an `llm/stream` waterfall interceptor (no provider mutual exclusion).
User decisions: context overflow solved by **budget-aware reframing**; fm serve managed by
**detection + guidance** (v1), auto-hosting deferred.

## Verified mechanisms (evidence-backed)

1. `ctx.sessionTitle` contract: `get`, `rename`, `refresh(session, signal?)`, `register(provider)`.
   `refresh()` takes **no route parameter** → the title route is decided by the title bundle
   config (`provider`/`model` pair override) or the session's logged request header.
   [Source: Inspect host Service catalog, `sessionTitle`.]
2. **Single provider registration**: a second `register()` on the service throws.
   [Source: dsh-session-title-llm README.] → v0.1's provider-swap design required disabling the
   stock entry; v0.2's interceptor design avoids this entirely (see 11).
3. Stock all-prompts config fields: `targetWords`, `targetCjkCharacters`, `maxInputBytes`,
   `maxOutputTokens`, `timeoutMs`, `provider`/`model`. **No trim/keep-last field**
   [Source: dsh-session-title-all-prompts-llm README] → budget-awareness cannot be done through
   stock configuration.
4. Executor contract: prepared input over `maxInputBytes` is **rejected, not truncated**;
   operational errors reject and the prior title is kept; only `refresh()` retries.
   [Source: dsh-session-title-llm README.]
5. Persistence: `ctx.configEditor.edit(entry, change(current, inherited))` writes a profile
   patch override and applies it through the Loader. `entries()` filters loader rows whose
   parent fiber entry id is `include`. **Resolved**: the live Config directory shows base-inserted
   entries as `include:<id>` (parent = root include), e.g. `include:session-title-llm`,
   `include:config-editor` → title entries pass the filter and are editable.
   [Source: dsh-config-editor src/index.ts L36-40; Inspect host Config.listConfigs directory.]
6. Page seats (client slots): `settings.section` = "one settings page per list entry"
   (registration `{id, order, label}`); `settings.models.footer` = extension area after
   provider rows (on-device guidance card); `shell.overlay` = floating layer (dialog shortcut).
   [Source: Inspect client Slots tree.]
7. Provider/model enumeration for the page: `ctx.llm` exposes `@Remote listProviders()` and
   `@Remote listConfigurableProviders()`. [Source: Inspect host Service catalog, `llm`.]
8. Token estimation: `ctx.tokenMeter.estimateMessage / measure / contextPressure`.
   [Source: Inspect host Service catalog.]
9. Apple on-device facts measured on this Mac (macOS 27.3, M1 Max, 32 GB):
   - `fm serve` (official, /usr/bin/fm) exposes OpenAI-compatible endpoints:
     `/health`, `/v1/models`, `/v1/chat/completions` (streaming + non-streaming).
     Models: `system` (on-device), `pcc` (Private Cloud Compute; unavailable outside Terminal
     context), custom via `--model-provider`.
   - Context window: **4096 tokens** (M1/M2, or any Mac on macOS 26); macOS 27 + M3-or-newer
     + 12 GB+ = 8192. [Source: Apple TN3193; apfel README rule.]
   - CJK token ratio measured with `fm count-tokens`: **0.656 tokens/char**
     (4800 chars = 3151; 12800 chars = 8401).
   - **Overflow = hard error**: 8401 tokens → HTTP 500
     `{"error":{"code":"500","message":"The session's transcript exceeded the model's context size.","type":"server_error"}}`.
     No silent truncation. In-window input completes normally (3151 tokens → 200 in ~3 s).
10. Stock bundle defaults (dsh-base cordis.patch.yml): `session-title`
    `{fallbackMaxWords: 5, fallbackMaxBytes: 40, maxTitleBytes: 80}`; title LLM
    `{targetWords: 5, targetCjkCharacters: 10, maxInputBytes: 4096, maxOutputTokens: 4096,
    timeoutMs: 60000}` with the stock comment that `maxOutputTokens` is "a ceiling against
    runaway output, not a length target" (reasoning models count reasoning as output).
11. **`llm/stream` is a hookable waterfall**: declared in dsh-llm src/index.ts L74-76
    (`@mode waterfall 'llm/stream'(this: LlmRuntime, options: GenerateOptions, next: () =>
    AsyncIterable<StreamChunk>)`) and dispatched at L1193-1195 via
    `ctx.waterfall(this, 'llm/stream', options, () => adapterStream(...))`. A listener can
    rewrite `options` (the request envelope) before calling `next()`.
    [Source: dsh-llm src/index.ts; lib/index.js L2508.] → budget-aware reframing of title
    requests without touching provider registration. (The host Event inspect catalog does not
    list this event; the source declaration and dispatch site are authoritative.)

## Open items (resolve during implementation)

- **A. (dissolved in v0.2)** Provider mutual exclusion no longer applies: the interceptor works
  with any registered provider, stock or custom.
- **B. (resolved)** configEditor editability of `include:<id>` title entries confirmed by the
  live Config directory (parent fiber = root include).
- **C. Route window source for the budget.** Interceptor computes it per request: stock routes
  read `contextWindow` from the provider entry config (e.g. llm-pi-ai `models[].contextWindow`);
  on-device routes use the chip/OS rule (4096/8192) or a page-provided override stored in our
  config. Optional calibration via `fm count-tokens` at page save time.
- **D. Title-request detection heuristic.** The interceptor must recognise title requests:
  match the system instruction (stock: "Create a concise title for an AI coding-assistant
  session…") plus the JSON-array user-message shape; keep the heuristic narrow and log misses.
- **E. Mode gate.** Interceptor active only when our config enables budget mode; config change
  reloads via HMR (dsh-hmr) — verify reload ordering for waterfall listeners.

## Architecture sketch (v0.2)

- **Client page**: `settings.section` entry `session-title-regen` ("Session titles"):
  current route display (follow-session / pinned), route picker from
  `llm.listProviders()/listConfigurableProviders()`, an Apple on-device row (detection via
  `subprocess.resolveExecutable('fm')` + port probe; guidance card with install/serve commands
  when absent, registered through `settings.models.footer`), budget-mode toggle + window
  override, save button → host `@Remote setSelection`.
- **Host service** (plugin, `@Remote`): `listRoutes()`, `getSelection()`, `setSelection()`,
  `onDeviceStatus()`. `setSelection()` pins `provider`/`model` via `configEditor.edit()` on the
  active title entry and writes budget settings into our own config.
- **Budget interceptor** (plugin host half, `ctx.on('llm/stream')`): for recognised title
  requests, compute the route window (open item C), estimate the framed input with
  `tokenMeter.estimateMessage` plus a calibration margin, and — when over — rebuild the
  messages JSON keeping the first message plus the most recent messages within budget;
  rewrite `options.messages`, then `next()`. Large-window routes pass through untouched.
  On any failure the interceptor steps aside (no rewrite) so stock behavior is preserved.
- **Failure UX unchanged**: silent feedback, title retained, pinned (`source: user`) titles stay pinned.

## Test plan

1. Strata unreachable + on-device pin: regen succeeds via fm for a small session.
2. Long session over window: budget mode trims and succeeds; budget off yields the 500 →
   prior title kept + warning log.
3. Pass-through: stock route with large window (e.g. contextWindow 262144) is never rewritten.
4. Detection robustness: non-title requests (agent loop, tools) are never rewritten.
5. configEditor pin round-trip on the title entry; HMR reload on budget-mode toggle.
6. Page enumeration with account + local providers present; on-device absent guidance path.