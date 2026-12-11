# Design: title model selection page + Apple on-device route

Status: draft v0.1 (2026-12-11). Supersedes nothing; companion to README.
User decisions taken: context overflow solved by a **budget-aware title provider**;
fm serve management by **detection + guidance** (v1), auto-hosting deferred.

## Verified mechanisms (evidence-backed)

1. `ctx.sessionTitle` contract: `get`, `rename`, `refresh(session, signal?)`, `register(provider)`.
   `refresh()` takes **no route parameter** → the title route is decided by the title bundle
   config (`provider`/`model` pair override) or the session's logged request header.
   [Source: Inspect host Service catalog, `sessionTitle`.]
2. **Single provider registration**: a second `register()` on the service throws.
   [Source: dsh-session-title-llm README.] → a budget-aware provider and a stock provider
   are mutually exclusive at runtime; enabling one requires disabling the other.
3. Stock all-prompts config fields: `targetWords`, `targetCjkCharacters`, `maxInputBytes`,
   `maxOutputTokens`, `timeoutMs`, `provider`/`model`. **No trim/keep-last field**
   [Source: dsh-session-title-all-prompts-llm README] → budget-aware framing cannot be done
   through stock configuration; it requires our own provider.
4. Executor contract: prepared input over `maxInputBytes` is **rejected, not truncated**;
   operational errors reject and the prior title is kept; only `refresh()` retries.
   [Source: dsh-session-title-llm README.]
5. Persistence: `ctx.configEditor.edit(entry, change(current, inherited))` writes a profile
   patch override and applies it through the Loader. `entries()` filters loader rows whose
   parent fiber entry id is `include`. [Source: dsh-config-editor src/index.ts L36-40.]
   → whether base-inserted title entries pass this filter must be tested live (open item B).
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

## Open items (resolve during implementation)

- **A. Provider mutual-exclusion toggle.** How to disable the stock title provider entry and
  enable ours (and back). Candidates: (1) static bundle patch disable row keyed by our config
  (patch rows are static per install); (2) runtime disable-row write (configEditor edits config
  only; raw patch-file write + HMR reload is [推测] unverified); (3) v1 semi-auto: page emits a
  copy-paste patch snippet and reloads. Decide at implementation; v1 may ship (3) with guidance.
- **B. configEditor editability** of base-inserted title entries (`entries()` filter). Test live.
- **C. Route window source for the budget.** Prefer: page probes `fm count-tokens` on save and
  stores the measured window in our config for on-device rows; stock routes read
  `contextWindow` from the provider entry config (e.g. llm-pi-ai `models[].contextWindow`).
- **D. Mode switch mechanics** without HMR surprises (our provider registers at apply time
  based on our config; mode change needs a reload path).

## Architecture sketch

- **Client page**: `settings.section` entry `session-title-regen` ("Session titles"):
  current route display (follow-session / pinned), route picker from
  `llm.listProviders()/listConfigurableProviders()`, an Apple on-device row (detection via
  `subprocess.resolveExecutable('fm')` + port probe; guidance card with install/serve commands
  when absent, registered through `settings.models.footer`), stock-vs-budget mode toggle,
  save button → host `@Remote setSelection`.
- **Host service** (plugin, `@Remote`): `listRoutes()`, `getSelection()`, `setSelection()`,
  `onDeviceStatus()`. `setSelection()` pins `provider`/`model` via `configEditor.edit()` on the
  active title entry and writes budget settings (derived `maxInputBytes`, small
  `maxOutputTokens` for small windows).
- **Budget-aware provider** (our host half, registers only in budget mode): system instruction +
  JSON of messages trimmed to the route window — keep the first message plus the most recent
  messages within the token budget (tokenMeter estimate with calibration margin); small output
  cap; on any failure keep the prior title (existing contract, silent console.error).
- **Failure UX unchanged**: silent feedback, title retained, pinned (`source: user`) titles stay pinned.

## Test plan

1. Strata unreachable + on-device pin: regen succeeds via fm for a small session.
2. Long session over window: budget mode trims and succeeds; stock mode yields the 500 →
   prior title kept + warning log.
3. configEditor editability check on the title entry (open item B).
4. Page enumeration with account + local providers present.
5. Mode toggle round-trip (stock ↔ budget) across reloads.