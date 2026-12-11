/**
 * Host half of dsh-session-title-regen.
 *
 * Registers:
 * - `/session-title-regen` — regenerate the session title (existing behaviour).
 * - an `llm/stream` interceptor that reframes title requests so their input fits
 *   the route's context window. Small-window routes (notably the Apple on-device
 *   model, 4096 tokens) hard-fail with HTTP 500 ("transcript exceeded the model's
 *   context size") when the framed conversation is too large; the interceptor
 *   trims the conversation JSON to the window instead of letting the request fail.
 * - `/session-title-models`, `/session-title-model-set`, `/session-title-ondevice`
 *   — the data API for the client model-selection panel. Command arguments travel
 *   as JSON in `invocation.rawInput`; results return as JSON in `CommandExecution.text`.
 *
 * Services are resolved lazily with `ctx.get` because the title/provider/config
 * bundles are optional mounts; the interceptor degrades to pass-through when any
 * of them is unavailable.
 */

export const inject = ['commands']

/** Prefix the stock title providers use to frame the conversation JSON. */
const TITLE_FRAME = /^(?:Generate|Update) the session title from this JSON (?:array of human messages|object)/
/** Tokens reserved for the system instruction plus model output (conservative). */
const OUTPUT_RESERVE_TOKENS = 512
/** Fallback tokens-per-char estimate (CJK-heavy) when tokenMeter is unavailable. */
const FALLBACK_TOKENS_PER_CHAR = 0.6
/** Default port for `fm serve` health probing. */
const ONDEVICE_DEFAULT_PORT = 1976
/** On-device context window when chip/OS detection is unavailable (M1/M2, macOS 26). */
const ONDEVICE_DEFAULT_WINDOW = 4096

export function apply(ctx) {
  registerRegen(ctx)
  registerInterceptor(ctx)
  registerOnDevice(ctx)
  registerModels(ctx)
  registerModelSet(ctx)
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
      return titles.refresh(session, invocation.signal).then(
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
 * request fits. Any failure steps aside (the original request proceeds unchanged).
 */
function registerInterceptor(ctx) {
  ctx.on('llm/stream', (options, next) => {
    try {
      const trimmed = trimTitleRequest(ctx, options)
      if (trimmed !== undefined) options.messages = trimmed
    } catch (err) {
      console.error('[dsh-session-title-regen] interceptor step-aside:', err?.message ?? err)
    }
    return next()
  }, { global: true })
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
 * Resolve the route's context window synchronously from provider configuration
 * (`models[].contextWindow`). Returns undefined when unknown, so the interceptor
 * passes the request through untouched rather than trimming blindly.
 */
function resolveWindow(ctx, provider, model) {
  const editor = ctx.get('configEditor')
  if (!editor || typeof editor.configuration !== 'function') return undefined
  try {
    for (const { inherited, override } of editor.configuration()) {
      const merged = { ...inherited, ...override }
      const providers = merged.providers
      if (providers && typeof providers === 'object' && providers[provider]) {
        const models = providers[provider].models
        if (Array.isArray(models)) {
          const entry = models.find((m) => m && m.id === model)
          if (entry && typeof entry.contextWindow === 'number') return entry.contextWindow
        }
      }
    }
  } catch {
    // configuration unavailable: unknown window
  }
  return undefined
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
 * Return a rewritten messages array when a title request exceeds its route
 * window, otherwise undefined (pass through). Never throws to the caller.
 */
function trimTitleRequest(ctx, options) {
  const messages = options && options.messages
  if (!Array.isArray(messages)) return undefined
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
  if (index < 0) return undefined

  const parsed = parseFrame(framed)
  if (!parsed || !Array.isArray(parsed.conversation)) return undefined

  const window = resolveWindow(ctx, options.provider, options.model)
  if (window === undefined || window <= 0) return undefined
  const budget = window - OUTPUT_RESERVE_TOKENS
  if (budget <= 0) return undefined

  const conversation = parsed.conversation
  if (estimateTokens(ctx, conversation) <= budget) return undefined

  const trimmed = trimConversation(ctx, conversation, budget)
  if (trimmed.length >= conversation.length) return undefined

  const rebuilt = buildFrame(parsed.prefix, parsed.currentTitle, trimmed)
  const nextMessages = messages.slice()
  nextMessages[index] = rebuildMessage(messages[index], rebuilt)
  return nextMessages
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
    description: '检测 Apple 本地模型服务（fm serve）状态',
    async handler(invocation) {
      const status = await onDeviceStatus(ctx, invocation.signal)
      return { kind: 'success', text: JSON.stringify(status) }
    },
  })
}

async function onDeviceStatus(ctx, signal) {
  const status = {
    fmFound: false,
    healthy: false,
    port: ONDEVICE_DEFAULT_PORT,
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

/* ------------------------------------------------------------------ models */

function registerModels(ctx) {
  ctx.commands.register({
    name: 'session-title-models',
    description: '列出标题生成可用路由与当前选择',
    async handler(invocation) {
      const routes = []
      const llm = ctx.get('llm')
      try {
        const providers = llm && typeof llm.listConfigurableProviders === 'function'
          ? await llm.listConfigurableProviders()
          : llm && typeof llm.listProviders === 'function'
            ? await llm.listProviders()
            : []
        for (const provider of providers ?? []) {
          const route = mapProvider(provider)
          if (route) routes.push(route)
        }
      } catch {
        // enumeration unavailable: report an empty route list
      }
      const onDevice = await onDeviceStatus(ctx, invocation.signal)
      return {
        kind: 'success',
        text: JSON.stringify({ routes, current: currentTitlePin(ctx), onDevice }),
      }
    },
  })
}

/** Best-effort mapping of a provider info object to { provider, models }. */
function mapProvider(provider) {
  if (!provider || typeof provider !== 'object') return undefined
  const id = provider.id ?? provider.provider ?? provider.name
  if (!id) return undefined
  const models = Array.isArray(provider.models)
    ? provider.models.map((m) => ({
        id: m?.id ?? m,
        name: m?.name ?? (typeof m === 'string' ? m : undefined),
        contextWindow: m?.contextWindow ?? m?.context?.contextWindow,
      }))
    : []
  return { provider: id, name: provider.name ?? id, models }
}

/** Read the pinned provider/model from the active title configuration entry. */
function currentTitlePin(ctx) {
  const editor = ctx.get('configEditor')
  if (!editor || typeof editor.configuration !== 'function') return null
  try {
    for (const { entry, inherited, override } of editor.configuration()) {
      const merged = { ...inherited, ...override }
      if (!isTitleProviderConfig(merged, entry)) continue
      if (typeof merged.provider === 'string' && typeof merged.model === 'string') {
        return { provider: merged.provider, model: merged.model }
      }
    }
  } catch {
    // ignore: report no pin
  }
  return null
}

/**
 * A title LLM provider config carries the target-length fields (or a provider
 * entry name). Matching on config content — not just the entry id — keeps this
 * robust to however the active title bundle is mounted, and excludes the
 * `session-title` service entry (which has no target fields).
 */
function isTitleProviderConfig(config, entry) {
  if (config && (typeof config.targetWords === 'number' || typeof config.targetCjkCharacters === 'number')) {
    return true
  }
  const name = String(entry?.name ?? entry?.id ?? '')
  return /session-title-(all-prompts|first-prompt)/.test(name)
}

/* --------------------------------------------------------------- model-set */

function registerModelSet(ctx) {
  ctx.commands.register({
    name: 'session-title-model-set',
    description: '固定标题生成路由（含 Apple 本地模型注册）',
    async handler(invocation) {
      let arg
      try {
        arg = JSON.parse(invocation.rawInput.trim())
      } catch {
        return { kind: 'error', text: 'Invalid JSON argument.' }
      }
      const editor = ctx.get('configEditor')
      if (!editor || typeof editor.edit !== 'function') {
        return { kind: 'error', text: 'Config editor unavailable.' }
      }
      try {
        if (arg.onDevice) await registerOnDeviceProvider(ctx, editor, arg)
        if (typeof arg.provider === 'string' && typeof arg.model === 'string') {
          await pinTitleRoute(ctx, editor, arg.provider, arg.model)
        }
        return { kind: 'success', text: JSON.stringify({ ok: true }) }
      } catch (err) {
        return { kind: 'error', text: String(err?.message ?? err) }
      }
    },
  })
}

async function pinTitleRoute(ctx, editor, provider, model) {
  const configs = editor.configuration() ?? []
  const targets = configs.filter(({ entry, inherited, override }) =>
    isTitleProviderConfig({ ...inherited, ...override }, entry))
  if (targets.length === 0) throw new Error('Title configuration entry not found.')
  for (const { entry } of targets) {
    await editor.edit(entry, (current) => ({ ...current, provider, model }))
  }
}

async function registerOnDeviceProvider(ctx, editor, arg) {
  const port = typeof arg.port === 'number' ? arg.port : ONDEVICE_DEFAULT_PORT
  const baseURL = typeof arg.baseURL === 'string'
    ? arg.baseURL
    : `http://127.0.0.1:${port}/v1`
  const contextWindow = typeof arg.contextWindow === 'number' ? arg.contextWindow : ONDEVICE_DEFAULT_WINDOW
  const configs = editor.configuration() ?? []
  // The configurable-LLM-provider entry is the one whose config carries a
  // `providers` map (matching on content, not entry id).
  const target = configs.find(({ inherited, override }) => {
    const merged = { ...inherited, ...override }
    return merged.providers && typeof merged.providers === 'object'
  })
  if (!target) throw new Error('LLM provider configuration entry not found.')
  await editor.edit(target.entry, (current) => {
    const providers = { ...(current.providers ?? {}) }
    providers.appleOnDevice = {
      api: 'openai-completions',
      baseURL,
      models: [{ id: 'system', contextWindow, input: ['text'] }],
    }
    return { ...current, providers }
  })
}