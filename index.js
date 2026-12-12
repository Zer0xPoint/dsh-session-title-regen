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

export const inject = ['commands']

/** Prefix the stock title providers use to frame the conversation JSON. */
const TITLE_FRAME = /^(?:Generate|Update) the session title from this JSON (?:array of human messages|object)/
/** Generate-frame prefix (no anchor); used to force a fresh title on manual regen. */
const GENERATE_FRAME_PREFIX = 'Generate the session title from this JSON array of human messages:\n'
/** Tokens reserved for the system instruction plus model output (conservative). */
const OUTPUT_RESERVE_TOKENS = 512
/** Fallback tokens-per-char estimate (CJK-heavy) when tokenMeter is unavailable. */
const FALLBACK_TOKENS_PER_CHAR = 0.6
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

/** In-flight `fm serve` spawn guard: { handle, port } while a spawned server is alive. */
let fmSpawn = null
/** Set while a manual `/session-title-regen` is in flight, so the interceptor drops the anchor. */
let manualRegen = false

export function apply(ctx) {
  registerRegen(ctx)
  registerInterceptor(ctx)
  registerOnDevice(ctx)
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
      // Mark a manual regen in flight so the interceptor drops the title anchor and
      // forces a fresh generation instead of the provider re-using the old title.
      manualRegen = true
      return titles.refresh(session, invocation.signal)
        .finally(() => { manualRegen = false })
        .then(
          (snapshot) => snapshot === undefined
            // No eligible prompts: nothing to regenerate; success no-op.
            ? { kind: 'success', text: 'No eligible prompts; title unchanged.' }
            : { kind: 'success', text: snapshot.title },
          (error) => ({ kind: 'error', text: String(error?.message ?? error) }),
        )
    },
  })
}

/* ------------------------------------------------------------- interceptor */

/**
 * Observe every streaming model call. For a recognised title request whose framed
 * conversation exceeds the route window, rewrite the framed JSON in place so the
 * request fits. When the request targets the Apple on-device route, also make sure
 * `fm serve` is up (spawning it on demand) before the stream is produced. Any
 * failure steps aside (the original request proceeds unchanged).
 */
function registerInterceptor(ctx) {
  ctx.on('llm/stream', (options, next) => {
    let analysis
    try {
      analysis = analyzeTitleRequest(ctx, options)
      if (analysis.trimmed !== undefined) options.messages = analysis.trimmed
    } catch (err) {
      console.error('[dsh-session-title-regen] interceptor step-aside:', err?.message ?? err)
      analysis = { isTitle: false, trimmed: undefined, route: undefined }
    }
    // On-device route: ensure the model service is running before the title streams.
    if (analysis.isTitle && analysis.route && isOnDeviceBaseURL(analysis.route.baseURL)) {
      return onDeviceTitleStream(ctx, next)
    }
    return next()
  }, { global: true })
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
    console.error('[dsh-session-title-regen] on-device ensure failed:', err?.message ?? err)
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

/** Estimate tokens for a conversation array (tokenMeter when available). */
function estimateTokens(ctx, conversation) {
  const text = JSON.stringify(conversation)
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
    return { contextWindow: undefined, baseURL: undefined }
  }
  try {
    for (const { inherited, override } of editor.configuration()) {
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
        if (contextWindow !== undefined || baseURL !== undefined) {
          return { contextWindow, baseURL }
        }
      }
    }
  } catch {
    // configuration unavailable: unknown route
  }
  return { contextWindow: undefined, baseURL: undefined }
}

/** Keep the first message plus the most recent messages that fit the budget. */
function trimConversation(ctx, conversation, budget) {
  if (conversation.length <= 1) return conversation
  const first = conversation[0]
  const rest = conversation.slice(1)
  let used = estimateTokens(ctx, [first])
  const kept = []
  for (let i = rest.length - 1; i >= 0; i -= 1) {
    const tokens = estimateTokens(ctx, [rest[i]])
    if (used + tokens > budget) break
    used += tokens
    kept.unshift(rest[i])
  }
  return [first, ...kept]
}

/**
 * Analyse a streaming request: whether it is a title request, the reframed messages
 * when the frame must be rewritten (manual-regen anchor drop and/or window trim,
 * otherwise undefined), and the resolved route. Never throws to the caller.
 */
function analyzeTitleRequest(ctx, options) {
  const messages = options && options.messages
  if (!Array.isArray(messages)) return { isTitle: false, trimmed: undefined, route: undefined }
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
  if (index < 0) return { isTitle: false, trimmed: undefined, route: undefined }

  const parsed = parseFrame(framed)
  if (!parsed || !Array.isArray(parsed.conversation)) {
    return { isTitle: true, trimmed: undefined, route: undefined }
  }

  // When a manual regen is in flight, downgrade an Update frame to a Generate frame:
  // drop the anchor (currentTitle) so the provider regenerates a fresh title instead
  // of locking onto the previous one. Verified: leftover stability lines in the
  // system prompt do not suppress regeneration once the user message carries no anchor.
  let prefix = parsed.prefix
  let currentTitle = parsed.currentTitle
  let frameChanged = false
  if (manualRegen && currentTitle !== undefined) {
    prefix = GENERATE_FRAME_PREFIX
    currentTitle = undefined
    frameChanged = true
  }

  let conversation = parsed.conversation
  const route = resolveRoute(ctx, options.provider, options.model)
  const window = route.contextWindow
  if (window !== undefined && window > 0) {
    const budget = window - OUTPUT_RESERVE_TOKENS
    if (budget > 0 && estimateTokens(ctx, conversation) > budget) {
      const trimmedConversation = trimConversation(ctx, conversation, budget)
      if (trimmedConversation.length < conversation.length) {
        conversation = trimmedConversation
        frameChanged = true
      }
    }
  }

  if (!frameChanged) return { isTitle: true, trimmed: undefined, route }
  const rebuilt = buildFrame(prefix, currentTitle, conversation)
  const nextMessages = messages.slice()
  nextMessages[index] = rebuildMessage(messages[index], rebuilt)
  return { isTitle: true, trimmed: nextMessages, route }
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
  if (probe.up && probe.isFm) return true
  if (port !== ONDEVICE_DEFAULT_PORT) return false
  if (fmSpawn && fmSpawn.port === port) return waitForFm(port, signal)
  const sub = ctx.get('subprocess')
  if (!sub || typeof sub.spawn !== 'function' || typeof sub.resolveExecutable !== 'function') {
    return false
  }
  let executable
  try {
    executable = await sub.resolveExecutable('fm', undefined, signal)
  } catch {
    executable = undefined
  }
  if (!executable) return false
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
    console.log(`[dsh-session-title-regen] started fm serve on port ${port}`)
  } catch (err) {
    console.error('[dsh-session-title-regen] fm spawn failed:', err?.message ?? err)
    return false
  }
  return waitForFm(port, signal)
}