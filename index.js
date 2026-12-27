/**
 * Host half of dsh-session-title-regen.
 *
 * Registers:
 * - `/session-title-regen` — regenerate the session title (existing behaviour).
 * - an `llm/stream` interceptor that reframes title requests so their input fits
 *   the route's context window, and — for the Apple on-device route — makes sure
 *   the on-device model service (`fm serve`) is running before the request
 *   streams, spawning it on demand when it is not.
 * - `/session-title-ondevice` — detect the Apple on-device model service
 *   (`fm serve`) and report its health and context window.
 *
 * Services are resolved lazily with `ctx.get` because the title/provider/config
 * bundles are optional mounts; the interceptor degrades to pass-through when any
 * of them is unavailable.
 */

import { homedir } from 'node:os'
import { appendFileSync } from 'node:fs'

export const inject = ['commands', 'llm']

/** Diagnostic file: the host pipes console output to the shell process only,
 *  so interceptor decisions are mirrored here to stay inspectable. */
const DIAG_FILE = '/tmp/dsh-session-title-regen.diag.log'
/** Unit tests set this to keep route-handler runs from appending to the shared diag log. */
const DIAG_DISABLED = process.env.DSH_TITLE_REGEN_NO_DIAG === '1'
function diag(msg) {
  if (DIAG_DISABLED) return
  try {
    appendFileSync(DIAG_FILE, `${new Date().toISOString()} ${msg}\n`)
  } catch { /* diagnostics must never break the request path */ }
}

/** Prefix the stock title providers use to frame the conversation JSON. */
const TITLE_FRAME = /^(?:Generate|Update) the session title from this JSON (?:array of human messages|object)/
/** Generate-frame prefix (no anchor); used to force a fresh title on manual regen. */
const GENERATE_FRAME_PREFIX = 'Generate the session title from this JSON array of human messages:\n'
/** Tokens reserved for the system instruction plus model output (conservative). */
const OUTPUT_RESERVE_TOKENS = 512
/** Fallback tokens-per-char estimate (CJK-heavy) when tokenMeter is unavailable. */
const FALLBACK_TOKENS_PER_CHAR = 0.6
/**
 * Hard ceiling on the framed conversation for the Apple on-device route, in tokens.
 * Measured against `fm serve` (model `system`, 4096-token window): a ~53-message /
 * 7645-char frame exceeds the window and fm answers 500 "transcript exceeded the
 * model's context size" (or collapses to a 2-token title); frames up to ~1400-2400
 * tokens still produce a full title. The generic budget (`window - OUTPUT_RESERVE`)
 * is far too generous here, and tokenMeter's heuristic under-counts fm's real
 * consumption, so the on-device route caps its input at this conservative ceiling
 * instead of trusting the per-route window.
 */
const ONDEVICE_MAX_INPUT_TOKENS = 2000
/**
 * Tokens-per-char estimate for the on-device route when tokenMeter is unavailable.
 * fm tokenises CJK heavier than the generic 0.6 fallback; 0.7 keeps the trim
 * conservative so a long frame is cut before fm rejects it.
 */
const ONDEVICE_TOKENS_PER_CHAR = 0.7
/**
 * Output-token cap the rebuilt manual-regen request asks the model for. The frozen
 * auxiliary title request carries `maxTokens: 1` (verified on the wire: fm receives
 * `max_completion_tokens: 1`), which caps every regenerated title to a single word
 * regardless of the configured `maxOutputTokens`. The interceptor dispatches its own
 * request, so it overrides this cap; 40 CJK characters need well under 128 tokens.
 */
const REGEN_MAX_OUTPUT_TOKENS = 128
/** Default port for `fm serve` health probing and on-demand spawn. */
const ONDEVICE_DEFAULT_PORT = 1976
/** On-device context window when chip/OS detection is unavailable (M1/M2, macOS 26). */
const ONDEVICE_DEFAULT_WINDOW = 4096
/** How long to wait for a freshly spawned `fm serve` to answer /health. */
const FM_READY_TIMEOUT_MS = 15000
/** Poll interval while waiting for `fm serve` to become healthy. */
const FM_PROBE_INTERVAL_MS = 400
/** Bounded diagnostic tail kept for a spawned `fm serve`'s output streams. */
const FM_OUTPUT_TAIL_BYTES = 32768
/** Base path of the settings bridge the client reaches over HTTP (see registerBridge). */
const BRIDGE_PREFIX = '/api/dsh-session-title-regen'
/**
 * Module names of the session-title LLM providers, in preference order. The settings page
 * reads/writes the title model on the live provider's config row; matching by module name
 * covers the built-in first-prompt provider (DSH 0.3.0+, `session-title-llm` row) and the
 * experimental all-prompts provider, and survives renames of these two.
 */
const TITLE_PROVIDER_MODULES = [
  '@deepseek-ai/dsh-session-title-first-prompt-llm',
  '@deepseek-ai/dsh-session-title-all-prompts-llm',
]
/**
 * Legacy title-provider config row id (pre-0.3.0 experimental bundle). Kept only so an
 * older profile that still mounts `optional-session-title-all-prompts` keeps working.
 */
const TITLE_CONFIG_ID = 'optional-session-title-all-prompts'

/** In-flight `fm serve` spawn guard: { handle, port } while a spawned server is alive. */
let fmSpawn = null
/**
 * Manual-regen intent, keyed by session id. A global boolean races: an automatic
 * title request that lands while any manual regen is in flight would also have its
 * anchor dropped. Keying by session id scopes the drop to the exact session the
 * user regenerated, and the entry is removed when that session's refresh settles.
 */
const manualRegenSessions = new Set()
/** True when a manual `/session-title-regen` is in flight for this session. */
function isManualRegen(sessionId) {
  return typeof sessionId === 'string' && manualRegenSessions.has(sessionId)
}

export function apply(ctx) {
  registerRegen(ctx)
  registerInterceptor(ctx)
  registerOnDevice(ctx)
  registerBridge(ctx)
}

/* ------------------------------------------------------------------ regen */

function registerRegen(ctx) {
  ctx.commands.register({
    name: 'session-title-regen',
    description: '重新生成当前会话标题（解除手动固定并重新生成）',
    handler(invocation) {
      const titles = ctx.get('sessionTitle')
      if (titles === undefined) {
        return { kind: 'error', text: 'Session title service unavailable.' }
      }
      const session = invocation.agent.session
      // Mark THIS session's manual regen in flight so the interceptor drops the title
      // anchor and forces a fresh generation instead of the provider re-using the old
      // title. Keyed by session id so an unrelated automatic request is never affected.
      const sessionId = session.id
      manualRegenSessions.add(sessionId)
      const clear = () => { manualRegenSessions.delete(sessionId) }
      return titles.refresh(session, invocation.signal)
        .then(
          (snapshot) => {
            clear()
            return snapshot === undefined
              // No eligible prompts: nothing to regenerate; success no-op.
              ? { kind: 'success', text: 'No eligible prompts; title unchanged.' }
              : { kind: 'success', text: snapshot.title }
          },
          (error) => {
            clear()
            return { kind: 'error', text: String(error?.message ?? error) }
          },
        )
    },
  })
}

/* ------------------------------------------------------------- interceptor */

/**
 * Observe every streaming model call. The request `options` arrive deep-frozen
 * (DSH freezes auxiliary title requests before dispatch), so the interceptor can
 * never rewrite them in place; instead, for any title request that needs a rewrite
 * (a manual regen's anchor drop and/or a window trim, manual or automatic), it
 * short-circuits the waterfall: it builds its own request, ensures the on-device
 * service is up, and yields that request's chunks in place of the downstream
 * stream. Every other request passes through unchanged, with the on-device
 * service ensured first when the route targets it. Any failure steps aside (the
 * original request proceeds unchanged).
 */
function registerInterceptor(ctx) {
  ctx.on('llm/stream', (options, next) => {
    const manual = isManualRegen(options.sessionId)
    let analysis
    try {
      analysis = analyzeTitleRequest(ctx, options, manual)
    } catch (err) {
      diag(`interceptor step-aside: ${err?.message ?? err}`)
      analysis = { isTitle: false, reframed: undefined, route: undefined }
    }
    if (analysis.isTitle) {
      diag(`interceptor: title request provider=${options.provider} model=${options.model} sessionId=${options.sessionId} manualRegen=${manual} route.baseURL=${analysis.route?.baseURL} isOnDevice=${isOnDeviceBaseURL(analysis.route?.baseURL)} reframed=${analysis.reframed !== undefined}`)
    }
    const isOnDevice = analysis.route !== undefined && isOnDeviceBaseURL(analysis.route.baseURL)
    // Any title request with a reframed payload — a manual regen's anchor drop and/or
    // a window trim, for manual or automatic updates — is rebuilt and dispatched by us,
    // so the anchor handling, trim, maxTokens override, and the Chinese language
    // directive all apply. The frozen request cannot be edited, so we short-circuit the
    // waterfall with our own rebuilt request instead.
    let stream
    if (analysis.isTitle && analysis.reframed !== undefined) {
      stream = rebuiltTitleStream(ctx, options, analysis.reframed, isOnDevice, next)
    } else if (analysis.isTitle && isOnDevice) {
      // On-device route with nothing to rewrite: ensure the model service is running,
      // then pass the frozen request through unchanged.
      diag('interceptor: on-device route, calling ensureFm')
      stream = onDeviceTitleStream(ctx, next)
    } else {
      stream = next()
    }
    // Strip <title>/</title> wrapper tokens some models (e.g. Qwen) emit around the
    // title, at this one chokepoint so every title path is covered; non-title requests
    // pass through untouched.
    return analysis.isTitle ? stripTitleMarkupFromStream(stream) : stream
  }, { global: true })
}

/**
 * Rebuilt-title stream: build a fresh title request from the reframed analysis (the
 * frame and system carry the anchor handling and trim decided upstream), ensure the
 * on-device service when the route targets it, and yield the fresh request's chunks
 * (short-circuiting the waterfall so the frozen request never streams). Used for both
 * manual regens and automatic updates that need a rewrite. Degrades to a plain
 * pass-through when the rebuild fails, so titling still attempts the original request.
 */
async function* rebuiltTitleStream(ctx, options, reframed, isOnDevice, next) {
  try {
    const rebuilt = rebuildTitleRequest(options, reframed)
    if (isOnDevice) {
      try {
        await ensureFm(ctx, ONDEVICE_DEFAULT_PORT)
      } catch (err) {
        diag(`title rebuild: on-device ensure failed: ${err?.message ?? err}`)
      }
    }
    diag(`title rebuild: dispatching rebuilt title request provider=${rebuilt.provider} model=${rebuilt.model} maxTokens=${rebuilt.maxTokens} systemHasAnchorRule=${/return it exactly unchanged/.test(rebuilt.system ?? '')}`)
    // Diagnostic: log the actual frame + system being sent to the model
    const userMsg = rebuilt.messages.find(m => m.role === 'user')
    const frameText = typeof userMsg?.content === 'string' ? userMsg.content : JSON.stringify(userMsg?.content)
    diag(`title rebuild: frame preview (first 160 chars): ${frameText?.slice(0, 160)}`)
    diag(`title rebuild: system preview (first 200 chars): ${String(rebuilt.system ?? '').slice(0, 200)}`)
    // Diagnostic: capture what the model actually returns, so we can tell whether the
    // short title comes from the model or from DSH's downstream handling.
    let outText = ''
    let finishKind = 'none'
    try {
      for await (const chunk of ctx.llm.stream(rebuilt)) {
        if (chunk && chunk.type === 'finish') finishKind = chunk.reason?.kind ?? 'unknown'
        const text = chunkTextOf(chunk)
        if (text) outText += text
        yield chunk
      }
    } catch (err) {
      diag(`title rebuild: stream error: ${err?.message ?? err}`)
      throw err
    }
    diag(`title rebuild: model returned finish=${finishKind} text=${JSON.stringify(outText.slice(0, 120))} (${outText.length} chars)`)
  } catch (err) {
    diag(`title rebuild: rebuild/dispatch failed, falling back to pass-through: ${err?.message ?? err}`)
    yield* next()
  }
}

/** Extract text from one LLM stream chunk, tolerating the various chunk shapes. */
function chunkTextOf(chunk) {
  if (!chunk || typeof chunk !== 'object') return ''
  if (typeof chunk.text === 'string') return chunk.text
  if (typeof chunk.delta === 'string') return chunk.delta
  const delta = chunk.delta
  if (delta && typeof delta.content === 'string') return delta.content
  const choices = chunk.choices
  if (Array.isArray(choices) && choices[0]) {
    const d = choices[0].delta ?? choices[0].message ?? {}
    if (typeof d.content === 'string') return d.content
  }
  return ''
}

/** Matches <title> / </title> wrapper tokens (tolerant of case, spacing, attributes). */
const TITLE_TAG_RE = /<\s*\/?\s*title\b[^>]*>/gi

/** Remove <title>/</title> wrapper tokens from a string (token-level, not paired). */
function stripTitleMarkup(text) {
  if (typeof text !== 'string' || text.indexOf('<') === -1) return text
  return text.replace(TITLE_TAG_RE, '')
}

/**
 * Wrap a title-request stream so <title>/</title> wrapper tokens some models emit
 * around the title are removed before downstream consumption. Buffers the (short)
 * title response, strips the markup once from the assembled text, and re-emits the
 * original chunks with the cleaned text placed in the first text-delta chunk — so
 * BlockAssembler accumulation and every other chunk shape are preserved. Non-text
 * chunks (block boundaries, finish, usage) pass through unchanged.
 */
async function* stripTitleMarkupFromStream(stream) {
  const chunks = []
  let text = ''
  for await (const chunk of stream) {
    chunks.push(chunk)
    if (chunk && chunk.type === 'text-delta' && typeof chunk.text === 'string') {
      text += chunk.text
    }
  }
  const cleaned = stripTitleMarkup(text)
  let placed = false
  for (const chunk of chunks) {
    if (chunk && chunk.type === 'text-delta') {
      yield placed ? { ...chunk, text: '' } : { ...chunk, text: cleaned }
      placed = true
    } else {
      yield chunk
    }
  }
  // Defensive: if text was assembled but no text-delta chunk carried it, emit it.
  if (!placed && cleaned !== '') {
    yield { type: 'text-delta', index: 0, text: cleaned }
  }
}

/**
 * Wrap the downstream stream so the on-device model service is ensured (spawned on
 * demand when down) before the first chunk is produced. Degrades to a plain
 * pass-through when the ensure step fails, so titling still attempts the request.
 */
async function* onDeviceTitleStream(ctx, next) {
  try {
    await ensureFm(ctx, ONDEVICE_DEFAULT_PORT)
  } catch (err) {
    diag(`on-device ensure failed: ${err?.message ?? err}`)
  }
  yield* next()
}

/** True when a baseURL points at a local `fm serve` endpoint (the on-device route). */
function isOnDeviceBaseURL(baseURL) {
  if (typeof baseURL !== 'string' || baseURL === '') return false
  try {
    const url = new URL(baseURL)
    const host = url.hostname
    const local = host === '127.0.0.1' || host === 'localhost' || host === '::1'
    if (!local) return false
    const port = url.port !== '' && url.port !== undefined
      ? Number(url.port)
      : url.protocol === 'https:' ? 443 : 80
    return port === ONDEVICE_DEFAULT_PORT
  } catch {
    return false
  }
}

/** Extract the text content of a request message (string or text-block array). */
function frameText(message) {
  if (!message) return undefined
  const content = message.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const texts = content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
    if (texts.length > 0) return texts.join('\n')
  }
  return undefined
}

/** Parse "…:\n<json>" into { prefix, currentTitle, conversation }. */
function parseFrame(text) {
  const newline = text.indexOf('\n')
  if (newline < 0) return undefined
  const prefix = text.slice(0, newline + 1)
  let json
  try {
    json = JSON.parse(text.slice(newline + 1))
  } catch {
    return undefined
  }
  if (Array.isArray(json)) return { prefix, currentTitle: undefined, conversation: json }
  if (json && typeof json === 'object' && Array.isArray(json.messages)) {
    return { prefix, currentTitle: json.currentTitle, conversation: json.messages }
  }
  return undefined
}

function buildFrame(prefix, currentTitle, conversation) {
  const body = currentTitle !== undefined
    ? JSON.stringify({ currentTitle, messages: conversation })
    : JSON.stringify(conversation)
  return prefix + body
}

/**
 * Estimate tokens for a conversation array. The on-device (fm) route uses a
 * conservative chars-per-token estimate instead of tokenMeter: fm tokenises CJK
 * heavier than the generic heuristic, and tokenMeter under-counts it, which let
 * over-long frames reach fm and be rejected (500) or collapsed. Other routes keep
 * tokenMeter when available, falling back to the generic length heuristic.
 */
function estimateTokens(ctx, conversation, onDevice) {
  const text = JSON.stringify(conversation)
  if (onDevice) {
    return Math.ceil(text.length * ONDEVICE_TOKENS_PER_CHAR)
  }
  const meter = ctx.get('tokenMeter')
  if (meter && typeof meter.estimateMessage === 'function') {
    try {
      const n = meter.estimateMessage({ role: 'user', content: text })
      if (typeof n === 'number' && Number.isFinite(n)) return n
    } catch {
      // fall through to the length heuristic
    }
  }
  return Math.ceil(text.length * FALLBACK_TOKENS_PER_CHAR)
}

/**
 * Resolve the route's context window and baseURL synchronously from provider
 * configuration (`models[].contextWindow`, `baseURL`). Both stay undefined when
 * unknown, so the interceptor passes the request through untouched rather than
 * trimming blindly or spawning a service for an unrelated route.
 */
function resolveRoute(ctx, provider, model) {
  const editor = ctx.get('configEditor')
  if (!editor || typeof editor.configuration !== 'function') {
    diag(`resolveRoute: configEditor unavailable`)
    return { contextWindow: undefined, baseURL: undefined }
  }
  try {
    const configs = editor.configuration()
    diag(`resolveRoute: configuration() returned ${configs.length} entries, looking for provider=${provider}`)
    for (const { inherited, override } of configs) {
      const merged = { ...inherited, ...override }
      const providers = merged.providers
      if (providers && typeof providers === 'object' && providers[provider]) {
        const config = providers[provider]
        const baseURL = typeof config.baseURL === 'string' && config.baseURL !== ''
          ? config.baseURL
          : undefined
        let contextWindow
        const models = config.models
        if (Array.isArray(models)) {
          const entry = models.find((m) => m && m.id === model)
          if (entry && typeof entry.contextWindow === 'number') contextWindow = entry.contextWindow
        }
        diag(`resolveRoute: found provider ${provider}, baseURL=${baseURL} contextWindow=${contextWindow}`)
        if (contextWindow !== undefined || baseURL !== undefined) {
          return { contextWindow, baseURL }
        }
      }
    }
    diag(`resolveRoute: provider ${provider} not found in any config entry`)
  } catch (err) {
    diag(`resolveRoute: configuration() threw: ${err?.message ?? err}`)
  }
  return { contextWindow: undefined, baseURL: undefined }
}

/** Keep the first message plus the most recent messages that fit the budget. */
function trimConversation(ctx, conversation, budget, onDevice) {
  if (conversation.length <= 1) return conversation
  const first = conversation[0]
  const rest = conversation.slice(1)
  let used = estimateTokens(ctx, [first], onDevice)
  const kept = []
  for (let i = rest.length - 1; i >= 0; i -= 1) {
    const tokens = estimateTokens(ctx, [rest[i]], onDevice)
    if (used + tokens > budget) break
    used += tokens
    kept.unshift(rest[i])
  }
  return [first, ...kept]
}

/* ------------------------------------------------- title-model selection */

/**
 * True when a config object carries the title providers' length target. `targetWords` is
 * unique to the session-title LLM providers (verified against the 0.3.0-rc.5 config
 * catalog), so it is a safe shape signal even when `provider`/`model` are absent — an
 * absent route means the provider inherits the main request's route.
 */
function isTitleConfigShape(config) {
  return Boolean(config) && typeof config === 'object' && config.targetWords !== undefined
}

/**
 * True when a `configEditor.configuration()` row is a session-title LLM provider's config
 * row. Matched by the provider's module name (primary), then by the legacy row id, then by
 * config shape, so the row resolves across DSH versions and package renames.
 */
function isTitleProviderRow(entry, merged) {
  const options = entry && entry.options ? entry.options : undefined
  if (options) {
    if (options.name !== undefined && TITLE_PROVIDER_MODULES.includes(options.name)) return true
    if (options.id === TITLE_CONFIG_ID) return true
  }
  return isTitleConfigShape(merged)
}

/**
 * Read the selected title model ({ provider, model }) from the title provider's config
 * entry. Returns undefined when the configEditor or the entry is unavailable, or when the
 * provider row sets no explicit route (it inherits the main request's route), so the
 * interceptor leaves the request's own route untouched.
 */
function readTitleSelection(ctx) {
  const editor = ctx.get('configEditor')
  if (!editor || typeof editor.configuration !== 'function') return undefined
  try {
    for (const { entry, inherited, override } of editor.configuration()) {
      const merged = { ...inherited, ...override }
      if (!isTitleProviderRow(entry, merged)) continue
      if (typeof merged.provider === 'string' && typeof merged.model === 'string') {
        return { provider: merged.provider, model: merged.model }
      }
    }
  } catch (err) {
    diag(`readTitleSelection: ${err?.message ?? err}`)
  }
  return undefined
}

/**
 * Persist the selected title model onto the title provider's config entry. configEditor
 * writes an id-targeted override that replaces the whole config row, so the full config
 * (inherited + current) is restated with the new provider/model. The target is the live
 * session-title LLM provider row (e.g. `session-title-llm`), which carries provider/model
 * independently of the main route. Returns true on success.
 */
async function writeTitleSelection(ctx, provider, model) {
  const editor = ctx.get('configEditor')
  if (!editor || typeof editor.edit !== 'function') return false
  try {
    for (const { entry, inherited, override } of editor.configuration()) {
      const merged = { ...inherited, ...override }
      if (isTitleProviderRow(entry, merged)) {
        await editor.edit(entry, (current, base) => ({ ...base, ...current, provider, model }))
        diag(`writeTitleSelection: title model set to ${provider}/${model}`)
        return true
      }
    }
    diag('writeTitleSelection: no session-title provider config row found')
  } catch (err) {
    diag(`writeTitleSelection: ${err?.message ?? err}`)
  }
  return false
}

/**
 * Analyse a streaming request: whether it is a title request, the reframed payload
 * when the frame must be rewritten (manual-regen anchor drop and/or window trim,
 * otherwise undefined), and the resolved route. Never throws to the caller. The
 * reframed payload carries the new frame text plus the trimmed conversation, so the
 * interceptor can rebuild its own request without touching the frozen options.
 */
function analyzeTitleRequest(ctx, options, manual) {
  const messages = options && options.messages
  if (!Array.isArray(messages)) return { isTitle: false, reframed: undefined, route: undefined }
  let index = -1
  let framed
  for (let i = 0; i < messages.length; i += 1) {
    const text = frameText(messages[i])
    if (text !== undefined && TITLE_FRAME.test(text)) {
      index = i
      framed = text
      break
    }
  }
  if (index < 0) return { isTitle: false, reframed: undefined, route: undefined }

  const parsed = parseFrame(framed)
  if (!parsed || !Array.isArray(parsed.conversation)) {
    return { isTitle: true, reframed: undefined, route: undefined }
  }

  // When a manual regen is in flight for THIS session, downgrade an Update frame to a
  // Generate frame: drop the anchor (currentTitle). Verified against the on-device
  // model: the anchor rule in the system prompt ("return it exactly unchanged … takes
  // priority over the target length") is what collapses the title to the old word, so
  // dropping the frame alone is not enough — the matching stability lines in the system
  // prompt are stripped too (see stripAnchorRules), otherwise the model gets
  // contradictory instructions and misbehaves.
  let prefix = parsed.prefix
  // Clean any <title> wrapper from the anchored title so the model receives clean input
  // and a polluted title does not feed back into the next request. The anchor is a plain
  // title string in current DSH; tolerate an object anchor ({ title, source }) as well.
  let currentTitle = parsed.currentTitle
  if (typeof currentTitle === 'string') {
    currentTitle = stripTitleMarkup(currentTitle)
  } else if (currentTitle !== null && typeof currentTitle === 'object' && typeof currentTitle.title === 'string') {
    const cleanedTitle = stripTitleMarkup(currentTitle.title)
    if (cleanedTitle !== currentTitle.title) currentTitle = { ...currentTitle, title: cleanedTitle }
  }
  let frameChanged = false
  let systemChanged = false
  if (manual && currentTitle !== undefined) {
    prefix = GENERATE_FRAME_PREFIX
    currentTitle = undefined
    frameChanged = true
    const system = typeof options.system === 'string' ? options.system : undefined
    if (system !== undefined) {
      const stripped = stripAnchorRules(system)
      if (stripped !== system) systemChanged = true
    }
    diag(`analyze: anchor DROPPED (manual=${manual}, had currentTitle) -> Generate frame; systemChanged=${systemChanged}`)
  } else {
    diag(`analyze: anchor KEPT (manual=${manual}, currentTitle=${currentTitle === undefined ? 'undefined' : 'present'}) prefix=${JSON.stringify(parsed.prefix.slice(0, 40))}`)
  }

  let conversation = parsed.conversation
  // Title-model selection: reroute the request to the user's chosen model when it differs
  // from the request's own route, so the settings page's choice applies to automatic and
  // manual titling alike. The rebuilt request carries the selection (rebuildTitleRequest).
  const selection = readTitleSelection(ctx)
  const routeChanged = selection !== undefined
    && (selection.provider !== options.provider || selection.model !== options.model)
  if (routeChanged) {
    diag(`analyze: route rewrite ${options.provider}/${options.model} -> ${selection.provider}/${selection.model}`)
  }
  const effectiveProvider = routeChanged ? selection.provider : options.provider
  const effectiveModel = routeChanged ? selection.model : options.model
  const route = resolveRoute(ctx, effectiveProvider, effectiveModel)
  const isOnDevice = route.baseURL !== undefined && isOnDeviceBaseURL(route.baseURL)
  const window = route.contextWindow
  // On-device (fm) route: cap the framed conversation at the measured safe ceiling
  // instead of the route window, because fm rejects/collapses over-long input and
  // tokenMeter under-counts its real consumption. Other routes keep the window budget.
  const budget = isOnDevice
    ? Math.min(ONDEVICE_MAX_INPUT_TOKENS, window !== undefined && window > 0 ? window - OUTPUT_RESERVE_TOKENS : ONDEVICE_MAX_INPUT_TOKENS)
    : (window !== undefined && window > 0 ? window - OUTPUT_RESERVE_TOKENS : undefined)
  if (budget !== undefined && budget > 0) {
    const estimated = estimateTokens(ctx, conversation, isOnDevice)
    if (estimated > budget) {
      const trimmedConversation = trimConversation(ctx, conversation, budget, isOnDevice)
      diag(`analyze: trim conversation for ${isOnDevice ? 'on-device' : 'route'} budget=${budget} estimated=${estimated} -> kept ${trimmedConversation.length}/${conversation.length} messages`)
      if (trimmedConversation.length < conversation.length) {
        conversation = trimmedConversation
        frameChanged = true
      }
    } else if (isOnDevice) {
      diag(`analyze: on-device conversation fits budget=${budget} estimated=${estimated} (${conversation.length} messages), no trim`)
    }
  }

  // On-device (fm) route: every title request must carry the Chinese directive —
  // short conversations otherwise pass through untouched, and fm ignores the
  // provider's "use the language of the messages" line for non-English input
  // (verified: a Chinese first message still titled "Number Sequence"). Idempotent:
  // the rebuilt request re-entering the interceptor already carries the directive,
  // so needsDirective goes false and recursion converges. When the provider wording
  // changed and the language line is gone, leave the request alone rather than
  // rebuilding forever without being able to inject the directive.
  const needsDirective = isOnDevice && typeof options.system === 'string'
    && !options.system.includes(LANGUAGE_DIRECTIVE)
    && options.system.includes(LANGUAGE_LINE_MARKER)
  if (needsDirective && !frameChanged && !systemChanged) {
    diag('analyze: on-device title request lacks Chinese directive -> rebuild for directive only')
  }
  if (!frameChanged && !systemChanged && !needsDirective && !routeChanged) return { isTitle: true, reframed: undefined, route }
  const frame = buildFrame(prefix, currentTitle, conversation)
  return { isTitle: true, reframed: { index, frame, conversation, systemChanged, selection: routeChanged ? selection : undefined }, route }
}

/**
 * Build a fresh title request from the frozen original: same route, system prompt,
 * purpose and cancellation, but a single unanchored Generate frame (and trimmed
 * conversation) in place of the original messages. The rebuilt request is
 * dispatchable through ctx.llm.stream, so the interceptor can short-circuit the
 * waterfall without rewriting the frozen options in place.
 */
function rebuildTitleRequest(options, reframed) {
  const messages = options.messages.map((message, i) =>
    i === reframed.index ? rebuildMessage(message, reframed.frame) : message,
  )
  const rebuilt = { ...options, messages }
  // Apply the title-model selection: reroute the rebuilt request to the chosen provider/model
  // so the settings page's pick governs this title (automatic or manual alike).
  if (reframed.selection) {
    rebuilt.provider = reframed.selection.provider
    rebuilt.model = reframed.selection.model
  }
  // Drop the anchor rule from the system prompt too: verified against the on-device
  // model, the "return it exactly unchanged … priority over the target length" lines
  // are what collapse the title to the old word. Removing only the frame anchor leaves
  // contradictory instructions (keep the old title, but none is supplied).
  if (reframed.systemChanged && typeof options.system === 'string') {
    rebuilt.system = stripAnchorRules(options.system)
  }
  // Force Chinese titles on every rebuilt request (manual regen and automatic update):
  // swap the provider's "use the language of the messages" line for an explicit
  // Chinese directive. Best-effort; a provider wording change leaves the line intact.
  if (typeof rebuilt.system === 'string') {
    const directed = applyLanguageDirective(rebuilt.system)
    if (directed !== rebuilt.system) diag('title rebuild: language directive applied (force Chinese)')
    rebuilt.system = directed
  }
  // The frozen request carries maxTokens: 1 (fm receives max_completion_tokens: 1),
  // which caps the regenerated title to one word. Override it so the model can emit
  // a full-length title. This is the actual root cause of the short titles.
  rebuilt.maxTokens = REGEN_MAX_OUTPUT_TOKENS
  return rebuilt
}

/**
 * Remove the four title-stability lines the all-prompts provider injects when an
 * anchor is present, so a manual regen asks for a fresh title instead of being told
 * to preserve the previous one. The lines are matched by stable substrings (not exact
 * equality) so minor provider wording changes still match; anything that does not
 * match is left untouched, keeping this a best-effort strip rather than a rewrite.
 */
function stripAnchorRules(system) {
  const ANCHOR_MARKERS = [
    'An existing title is supplied as currentTitle',
    'Follow-up questions, additional details within the same topic',
    'Keeping its exact wording takes priority over the target length',
    'Change the title only when the messages materially change',
  ]
  const lines = system.split('\n')
  const kept = lines.filter((line) => !ANCHOR_MARKERS.some((marker) => line.includes(marker)))
  return kept.join('\n')
}

/**
 * Force Chinese titles: replace the all-prompts provider's "Use the language of the
 * messages." line with an explicit Chinese directive, so a title is Chinese regardless
 * of the conversation's language. Matched by a stable substring (not exact equality);
 * when the provider wording changes and the line is not found, the original is left
 * untouched so titling still works (it just follows the message language).
 */
const LANGUAGE_DIRECTIVE = 'Always write the title in Chinese (简体中文), regardless of the language used in the messages.'
/** The provider line the directive replaces; also the injection-possible probe for `analyzeTitleRequest`. */
const LANGUAGE_LINE_MARKER = 'Use the language of the messages'
function applyLanguageDirective(system) {
  if (typeof system !== 'string') return system
  const lines = system.split('\n')
  let replaced = false
  const kept = lines.map((line) => {
    if (!replaced && line.includes(LANGUAGE_LINE_MARKER)) {
      replaced = true
      return LANGUAGE_DIRECTIVE
    }
    return line
  })
  return kept.join('\n')
}

/** Replace a message's text content while preserving its content shape. */
function rebuildMessage(message, text) {
  if (Array.isArray(message.content)) {
    return { ...message, content: [{ type: 'text', text }] }
  }
  return { ...message, content: text }
}

/* --------------------------------------------------------------- on-device */

function registerOnDevice(ctx) {
  ctx.commands.register({
    name: 'session-title-ondevice',
    description: '检测 Apple 本地模型服务（fm serve）状态；可附端口号，默认 1976',
    async handler(invocation) {
      const port = parsePort(invocation.rawInput) ?? ONDEVICE_DEFAULT_PORT
      const status = await onDeviceStatus(ctx, invocation.signal, port)
      return { kind: 'success', text: JSON.stringify(status) }
    },
  })
}

/** Parse an optional port number from the command's raw input. */
function parsePort(rawInput) {
  if (typeof rawInput !== 'string') return undefined
  const trimmed = rawInput.trim()
  if (!/^\d+$/.test(trimmed)) return undefined
  const port = Number(trimmed)
  return port >= 1 && port <= 65535 ? port : undefined
}

async function onDeviceStatus(ctx, signal, port = ONDEVICE_DEFAULT_PORT) {
  const status = {
    fmFound: false,
    healthy: false,
    port,
    window: ONDEVICE_DEFAULT_WINDOW,
    serveCommand: 'fm serve',
  }
  const sub = ctx.get('subprocess')
  if (sub && typeof sub.resolveExecutable === 'function') {
    try {
      const executable = await sub.resolveExecutable('fm', undefined, signal)
      status.fmFound = Boolean(executable)
      if (executable) status.executable = executable
    } catch {
      status.fmFound = false
    }
  }
  if (status.fmFound) {
    try {
      const response = await fetch(`http://127.0.0.1:${status.port}/health`, { signal })
      status.healthy = Boolean(response && response.ok)
    } catch {
      status.healthy = false
    }
  }
  return status
}

/* ----------------------------------------------------- on-device lifecycle */

/** Probe `fm serve` /health; report whether it is up and recognisably an fm server. */
async function probeFm(port, signal) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`, { signal })
    if (!response || !response.ok) return { up: false, isFm: false }
    const body = await response.json()
    const isFm = Boolean(body && (body.status !== undefined || Array.isArray(body.models)))
    return { up: true, isFm }
  } catch {
    return { up: false, isFm: false }
  }
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    if (signal) {
      signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
    }
  })
}

/** Poll /health until an fm server answers or the ready timeout elapses. */
async function waitForFm(port, signal) {
  const deadline = Date.now() + FM_READY_TIMEOUT_MS
  for (;;) {
    if (signal?.aborted) return false
    const probe = await probeFm(port, signal)
    if (probe.up && probe.isFm) return true
    if (Date.now() >= deadline) return false
    await sleep(FM_PROBE_INTERVAL_MS, signal)
  }
}

/**
 * Make sure an `fm serve` server is running on the on-device port, spawning it on
 * demand when it is down. Only the default on-device port is managed, so an
 * unrelated local route is never handed an fm server. Idempotent: a live or
 * in-flight spawn is reused rather than duplicated. The spawned server is not tied
 * to the calling request's signal — it outlives the request and is reaped by the
 * subprocess service when the harness shuts down.
 */
async function ensureFm(ctx, port = ONDEVICE_DEFAULT_PORT, signal) {
  const probe = await probeFm(port, signal)
  diag(`ensureFm: probe up=${probe.up} isFm=${probe.isFm}`)
  if (probe.up && probe.isFm) return true
  if (port !== ONDEVICE_DEFAULT_PORT) return false
  if (fmSpawn && fmSpawn.port === port) return waitForFm(port, signal)
  const sub = ctx.get('subprocess')
  diag(`ensureFm: subprocess available=${!!sub} hasSpawn=${typeof sub?.spawn === 'function'} hasResolveExecutable=${typeof sub?.resolveExecutable === 'function'}`)
  if (!sub || typeof sub.spawn !== 'function' || typeof sub.resolveExecutable !== 'function') {
    diag('ensureFm: subprocess service unavailable, cannot spawn fm')
    return false
  }
  let executable
  try {
    executable = await sub.resolveExecutable('fm', undefined, signal)
    diag(`ensureFm: resolveExecutable('fm') = ${executable}`)
  } catch (err) {
    diag(`ensureFm: resolveExecutable failed: ${err?.message ?? err}`)
    executable = undefined
  }
  if (!executable) {
    diag('ensureFm: fm executable not found, cannot spawn')
    return false
  }
  try {
    const handle = sub.spawn({
      argv: [executable, 'serve', '--port', String(port)],
      cwd: homedir(),
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: FM_OUTPUT_TAIL_BYTES },
        stderr: { maxBytes: FM_OUTPUT_TAIL_BYTES },
      },
      graceMs: 5000,
    })
    fmSpawn = { handle, port }
    const clear = () => {
      if (fmSpawn && fmSpawn.handle === handle) fmSpawn = null
    }
    handle.done.then(clear, clear)
    diag(`started fm serve on port ${port}`)
  } catch (err) {
    diag(`fm spawn failed: ${err?.message ?? err}`)
    return false
  }
  return waitForFm(port, signal)
}

/* ------------------------------------------------------- settings bridge */

/** True for a loopback hostname (the GUI's own origin). */
function isLoopbackHostname(hostname) {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1'
}

/** True for a loopback IP address (IPv4-mapped IPv6 tolerated). */
function isLoopbackAddress(address) {
  if (typeof address !== 'string') return false
  const ip = address.replace(/^::ffff:/, '')
  return ip === '127.0.0.1' || ip === '::1' || ip.startsWith('127.')
}

/**
 * Gate the bridge: reject cross-site requests (confused deputy), require a same-origin
 * Host/Origin pair, and allow loopback callers or a server bound to the same local
 * address. Mirrors the admission dsh-free-search applies to its settings bridge.
 */
function isBridgeRequestAllowed(request) {
  const host = request.headers.host
  if (typeof host !== 'string') return false
  let hostUrl
  try { hostUrl = new URL(`http://${host}`) } catch { return false }
  if (request.headers['sec-fetch-site'] === 'cross-site') return false
  const origin = request.headers.origin
  if (origin !== undefined) {
    try { if (new URL(origin).host !== hostUrl.host) return false } catch { return false }
  }
  if (isLoopbackHostname(hostUrl.hostname)) {
    const remote = request.socket ? request.socket.remoteAddress : undefined
    return remote === undefined || isLoopbackAddress(remote)
  }
  const local = request.socket ? request.socket.localAddress : undefined
  if (typeof local === 'string' && local !== '0.0.0.0' && local !== '::') {
    try {
      return new URL(`http://${local.includes(':') ? `[${local}]` : local}`).hostname === hostUrl.hostname
    } catch { return false }
  }
  return false
}

function writeJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

/** Read a POST body as JSON, tolerating an empty or malformed body. */
function readJsonBody(req) {
  return new Promise((resolve) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      try { resolve(body ? JSON.parse(body) : {}) } catch { resolve({}) }
    })
  })
}

/**
 * The settings bridge routes. `describe` returns the current title-model selection plus the
 * routable model list; `select` persists a chosen provider/model onto the title provider's
 * config. Both are POST and loopback-gated, matching the dsh-free-search bridge.
 */
function makeBridgeRoutes(ctx) {
  const guard = (req, res) => {
    if (!isBridgeRequestAllowed(req)) {
      writeJson(res, 403, { error: 'requests must come from the local host' })
      return false
    }
    if (req.method !== 'POST') {
      writeJson(res, 405, { error: `method not allowed: ${req.method ?? ''}` })
      return false
    }
    return true
  }
  const describe = async (req, res) => {
    if (!guard(req, res)) return
    const selection = readTitleSelection(ctx)
    const models = []
    try {
      for (const provider of ctx.llm.listProviders()) {
        try {
          for (const model of await ctx.llm.listModels(provider.id)) {
            models.push({
              provider: provider.id,
              providerName: typeof provider.name === 'string' ? provider.name : provider.id,
              model: model.id,
              modelName: typeof model.name === 'string' ? model.name : model.id,
            })
          }
        } catch { /* a provider without a listable model set is skipped */ }
      }
    } catch (err) {
      diag(`bridge describe: listProviders failed: ${err?.message ?? err}`)
    }
    writeJson(res, 200, { selection, models })
  }
  const select = async (req, res) => {
    if (!guard(req, res)) return
    const body = await readJsonBody(req)
    const provider = typeof body.provider === 'string' ? body.provider : undefined
    const model = typeof body.model === 'string' ? body.model : undefined
    if (provider === undefined || model === undefined) {
      writeJson(res, 400, { error: 'provider and model are required' })
      return
    }
    const ok = await writeTitleSelection(ctx, provider, model)
    writeJson(res, ok ? 200 : 500, ok ? { ok: true } : { error: 'title config entry unavailable' })
  }
  return [
    { kind: 'exact', path: `${BRIDGE_PREFIX}/describe`, handler: describe },
    { kind: 'exact', path: `${BRIDGE_PREFIX}/select`, handler: select },
  ]
}

/**
 * Register the settings bridge on the web server. Routes register lazily (only once the
 * webServer service is available) and each in its own effect, so a failure disposes the
 * routes registered before it instead of leaking them. A context without `inject` (a bare
 * test harness) skips the bridge rather than throwing.
 */
function registerBridge(ctx) {
  if (typeof ctx.inject !== 'function') {
    diag('registerBridge: context has no inject, bridge not registered')
    return
  }
  ctx.inject(['webServer'], (sctx) => {
    for (const route of makeBridgeRoutes(ctx)) {
      sctx.effect(() => sctx.get('webServer').register(route), `dsh-session-title-regen: ${route.path}`)
    }
  })
}
