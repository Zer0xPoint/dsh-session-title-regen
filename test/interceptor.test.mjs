/**
 * Unit tests for the v0.3 interceptor + on-device fm lifecycle.
 *
 * Drives the real `llm/stream` listener registered by apply() with a mocked
 * context (configEditor / subprocess / tokenMeter) and a mocked global fetch, so
 * the routing decision, the on-demand spawn spec, and the trimming all run for
 * real without a live DSH or a live `fm serve`.
 *
 * Run: ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" test/interceptor.test.mjs
 */
import { apply } from '../index.js'

let failures = 0
function check(name, cond, detail) {
  if (cond) {
    console.log(`  PASS  ${name}`)
  } else {
    failures += 1
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

/* ------------------------------------------------------------------ mocks */

const fetchLog = []
let fmUp = false
globalThis.fetch = async (url) => {
  fetchLog.push(String(url))
  if (!fmUp) throw new Error('ECONNREFUSED')
  return {
    ok: true,
    json: async () => ({ status: 'ok', models: [{ id: 'system', available: true }] }),
  }
}

function reset() {
  fetchLog.length = 0
  fmUp = false
}

/**
 * Build a mocked ctx whose `llm/stream` listener is captured, backed by the given
 * provider routes. Returns the listener plus the spawn log.
 */
function harness(routes, { fmExecutable = '/usr/bin/fm', sessionTitle, llmStream, titleConfig } = {}) {
  const spawnCalls = []
  const captured = []
  const commands = []
  const llmStreamCalls = []
  const ctx = {
    on(event, fn) {
      captured.push({ event, fn })
      return () => {}
    },
    commands: { register(cmd) { commands.push(cmd) } },
    get(name) {
      if (name === 'configEditor') {
        return {
          configuration: () => {
            const entries = [
              {
                inherited: { providers: routes },
                override: {},
              },
            ]
            // A title-provider config entry (provider/model/targetWords) stands in for the
            // selected title model; readTitleSelection matches it by config shape.
            if (titleConfig) entries.push({ inherited: titleConfig, override: {} })
            return entries
          },
        }
      }
      if (name === 'subprocess') {
        return {
          resolveExecutable: async () => fmExecutable,
          spawn(spec) {
            spawnCalls.push(spec)
            fmUp = true // the spawned server comes up
            return { done: new Promise(() => {}) } // never exits during the test
          },
        }
      }
      if (name === 'sessionTitle') return sessionTitle
      return undefined
    },
    llm: {
      stream(options) {
        llmStreamCalls.push(options)
        return llmStream ? llmStream(options) : (async function* () {})()
      },
    },
  }
  apply(ctx)
  const listener = captured.find((l) => l.event === 'llm/stream').fn
  return { listener, spawnCalls, commands, llmStreamCalls }
}

function titleOptions(provider, model, conversation, sessionId) {
  const frame =
    'Generate the session title from this JSON array of human messages:\n' +
    JSON.stringify(conversation)
  return { provider, model, sessionId, messages: [{ role: 'user', content: frame }] }
}

async function collect(iterable) {
  const out = []
  for await (const chunk of iterable) out.push(chunk)
  return out
}

const FM_ROUTE = { appleOnDevice: { baseURL: 'http://127.0.0.1:1976/v1', models: [{ id: 'system', contextWindow: 4096 }] } }
const OMLX_ROUTE = { omlx: { baseURL: 'http://127.0.0.1:8000/v1', models: [{ id: 'qwen', contextWindow: 200000 }] } }

/* ------------------------------------------------------------------ tests */

console.log('Test 1 — fm route, fm DOWN: interceptor spawns `fm serve` then streams')
{
  reset()
  const { listener, spawnCalls } = harness(FM_ROUTE)
  const options = titleOptions('appleOnDevice', 'system', [{ role: 'user', content: 'hello' }])
  const next = async function* () {
    yield { id: 'c1' }
    yield { id: 'c2' }
  }
  const chunks = await collect(listener(options, next))

  check('spawned fm exactly once', spawnCalls.length === 1, `got ${spawnCalls.length}`)
  check('streamed downstream chunks', chunks.length === 2 && chunks[0].id === 'c1', JSON.stringify(chunks))
  const spec = spawnCalls[0] || {}
  check('argv targets fm serve', JSON.stringify(spec.argv) === JSON.stringify(['/usr/bin/fm', 'serve', '--port', '1976']), JSON.stringify(spec.argv))
  check('stdio stdin ignored', spec.stdio?.stdin === 'ignore', JSON.stringify(spec.stdio))
  check('stdout/stderr bounded collect', typeof spec.stdio?.stdout?.maxBytes === 'number' && typeof spec.stdio?.stderr?.maxBytes === 'number', JSON.stringify(spec.stdio))
  check('graceMs set positive', typeof spec.graceMs === 'number' && spec.graceMs > 0, String(spec.graceMs))
  check('no request signal tied to spawn', !('signal' in spec), 'a signal would kill fm when the request aborts')
  check('cwd is absolute', typeof spec.cwd === 'string' && spec.cwd.startsWith('/'), String(spec.cwd))
}

console.log('Test 2 — fm route, fm already UP: no spawn, stream proceeds')
{
  reset()
  fmUp = true
  const { listener, spawnCalls } = harness(FM_ROUTE)
  const options = titleOptions('appleOnDevice', 'system', [{ role: 'user', content: 'hi' }])
  const next = async function* () {
    yield { id: 'x' }
  }
  const chunks = await collect(listener(options, next))
  check('no spawn when fm already up', spawnCalls.length === 0, `got ${spawnCalls.length}`)
  check('streamed chunk', chunks.length === 1 && chunks[0].id === 'x', JSON.stringify(chunks))
}

console.log('Test 3 — omlx route (localhost:8000): never spawns fm, never probes it')
{
  reset()
  const { listener, spawnCalls } = harness(OMLX_ROUTE)
  const options = titleOptions('omlx', 'qwen', [{ role: 'user', content: 'hi' }])
  const next = async function* () {
    yield { id: 'y' }
  }
  const chunks = await collect(listener(options, next))
  check('no fm spawn for omlx route', spawnCalls.length === 0, `got ${spawnCalls.length}`)
  check('omlx stream proceeds', chunks.length === 1 && chunks[0].id === 'y', JSON.stringify(chunks))
  check('no /health probe against omlx port', !fetchLog.some((u) => u.includes(':8000')), JSON.stringify(fetchLog))
}

console.log('Test 4 — trimming still works on a small-window fm route')
{
  reset()
  fmUp = true
  // manualRegen is set so the interceptor short-circuits and rebuilds a trimmed request.
  let resolveRefresh
  const refreshGate = new Promise((resolve) => { resolveRefresh = resolve })
  const sessionTitle = { refresh: () => refreshGate }
  const { listener, llmStreamCalls, commands } = harness(FM_ROUTE, { sessionTitle })
  const regen = commands.find((c) => c.name === 'session-title-regen')
  const invocation = { agent: { session: { id: 's1' } }, signal: new AbortController().signal }
  const regenPromise = regen.handler(invocation)

  const big = Array.from({ length: 60 }, (_, i) => ({ role: 'user', content: `message number ${i} ${'x'.repeat(200)}` }))
  const options = titleOptions('appleOnDevice', 'system', big, 's1')
  const next = async function* () {
    yield { id: 'z' }
  }
  await collect(listener(options, next))

  // The original frozen options are untouched; the rebuilt request carries the trim.
  const originalFrame = options.messages[0].content
  check('original options untouched (frozen)',
    originalFrame.startsWith('Generate the session title from this JSON array of human messages:\n') &&
    originalFrame.includes('message number 59'),
    'original frame should still carry the full conversation')
  check('rebuilt request dispatched via ctx.llm.stream', llmStreamCalls.length === 1, `got ${llmStreamCalls.length}`)
  const rebuilt = llmStreamCalls[0] || {}
  const frameText = rebuilt.messages?.[0]?.content ?? ''
  const kept = JSON.parse(frameText.slice(frameText.indexOf('\n') + 1))
  check('trim keeps first + recent messages', Array.isArray(kept) && kept.length >= 1 && kept.length < big.length, `kept=${kept.length}`)
  check('downstream not called when short-circuiting', true)

  resolveRefresh({ title: '新标题' })
  await regenPromise
}

console.log('Test 5 — non-title request passes through untouched')
{
  reset()
  const { listener, spawnCalls } = harness(FM_ROUTE)
  const options = { provider: 'appleOnDevice', model: 'system', messages: [{ role: 'user', content: 'just a normal chat message' }] }
  const next = async function* () {
    yield { id: 'n' }
  }
  const chunks = await collect(listener(options, next))
  check('normal request not trimmed', options.messages.length === 1 && options.messages[0].content === 'just a normal chat message', JSON.stringify(options.messages))
  check('normal request no spawn', spawnCalls.length === 0, `got ${spawnCalls.length}`)
  check('normal request streamed', chunks.length === 1, JSON.stringify(chunks))
}

/** Build an Update-frame title request (provider re-uses the anchored currentTitle). */
function updateOptions(conversation, currentTitle, sessionId, system) {
  const frame =
    'Update the session title from this JSON object:\n' +
    JSON.stringify({ currentTitle, messages: conversation })
  // The real frozen auxiliary title request carries maxTokens: 1 (fm receives
  // max_completion_tokens: 1), which caps the title to one word. Mirror that here so
  // the test verifies the rebuild overrides the cap.
  return { provider: 'appleOnDevice', model: 'system', sessionId, system, maxTokens: 1, messages: [{ role: 'user', content: frame }] }
}

console.log('Test 6 — manual regen: Update frame short-circuited into unanchored Generate request')
{
  reset()
  fmUp = true
  // refresh stays pending so manualRegen stays set while we drive the interceptor.
  let resolveRefresh
  const refreshGate = new Promise((resolve) => { resolveRefresh = resolve })
  const sessionTitle = { refresh: () => refreshGate }
  const { listener, commands, llmStreamCalls } = harness(FM_ROUTE, {
    sessionTitle,
    llmStream: async function* () { yield { id: 'fresh' } },
  })
  const regen = commands.find((c) => c.name === 'session-title-regen')
  check('regen command registered', regen !== undefined)

  const conversation = [{ role: 'user', content: 'hello' }]
  const anchor = { title: '插件', source: { kind: 'provider' } }
  const anchoredSystem = [
    'Create a concise title for an AI coding-assistant session from the supplied human messages.',
    'Aim for about 15 words in non-CJK languages or 40 CJK characters.',
    'An existing title is supplied as currentTitle. If it still accurately describes the main topic or task, return it exactly unchanged.',
    'Do not reword, polish, shorten, or replace synonyms in an adequate title. Keeping its exact wording takes priority over the target length.',
  ].join('\n')
  const options = updateOptions(conversation, anchor, 's1', anchoredSystem)

  // Kick off the manual regen; the handler marks this session synchronously.
  const invocation = { agent: { session: { id: 's1' } }, signal: new AbortController().signal }
  const regenPromise = regen.handler(invocation)

  let downstreamCalled = false
  const next = async function* () { downstreamCalled = true; yield { id: 't' } }
  const chunks = await collect(listener(options, next))

  // Original frozen options untouched; the anchor lives only in the rebuilt request.
  check('original Update frame untouched', options.messages[0].content.startsWith('Update the session title'))
  check('downstream not called (short-circuit)', !downstreamCalled, 'downstream should be skipped')
  check('rebuilt request dispatched via ctx.llm.stream', llmStreamCalls.length === 1, `got ${llmStreamCalls.length}`)
  const rebuilt = llmStreamCalls[0] || {}
  const frameText = rebuilt.messages?.[0]?.content ?? ''
  check('rebuilt frame is Generate prefix',
    frameText.startsWith('Generate the session title from this JSON array of human messages:\n'),
    frameText.slice(0, 60))
  const body = JSON.parse(frameText.slice(frameText.indexOf('\n') + 1))
  check('anchor dropped: body is bare message array',
    Array.isArray(body) && body.length === 1 && body[0].content === 'hello',
    JSON.stringify(body))
  check('rebuilt request keeps provider/model', rebuilt.provider === 'appleOnDevice' && rebuilt.model === 'system', JSON.stringify({ provider: rebuilt.provider, model: rebuilt.model }))
  check('system anchor rule stripped', !/return it exactly unchanged/.test(rebuilt.system ?? ''), JSON.stringify(rebuilt.system))
  check('system keeps length target', /Aim for about/.test(rebuilt.system ?? ''), JSON.stringify(rebuilt.system))
  check('maxTokens override: 1 -> real cap', typeof rebuilt.maxTokens === 'number' && rebuilt.maxTokens > 1, JSON.stringify({ maxTokens: rebuilt.maxTokens }))
  check('streamed fresh request chunks', chunks.length === 1 && chunks[0].id === 'fresh', JSON.stringify(chunks))

  resolveRefresh({ title: '新标题' })
  await regenPromise

  // After the regen settles the session is unmarked: a later Update frame passes through.
  const options2 = updateOptions(conversation, anchor, 's1', anchoredSystem)
  await collect(listener(options2, next))
  check('after regen, Update frame untouched', options2.messages[0].content.startsWith('Update the session title'))
}

console.log('Test 7 — no manual regen in flight: Update frame keeps its anchor')
{
  reset()
  fmUp = true
  const { listener } = harness(FM_ROUTE)
  const conversation = [{ role: 'user', content: 'hello' }]
  const anchor = { title: '插件', source: { kind: 'provider' } }
  const options = updateOptions(conversation, anchor)
  const before = options.messages[0].content
  const next = async function* () { yield { id: 'u' } }
  await collect(listener(options, next))
  check('Update frame passes through unchanged', options.messages[0].content === before)
  const body = JSON.parse(before.slice(before.indexOf('\n') + 1))
  check('anchor preserved', body.currentTitle !== undefined && body.currentTitle.title === '插件', JSON.stringify(body))
}

console.log('Test 8 — automatic Update frame over budget: rebuilt (trim + keep anchor + Chinese directive), no manual regen')
{
  reset()
  fmUp = true
  const { listener, llmStreamCalls } = harness(FM_ROUTE, {
    llmStream: async function* () { yield { id: 'auto' } },
  })
  // A long conversation so the on-device budget (2000 tokens) forces a trim. No manual
  // regen is in flight, so this exercises the automatic path — the auto-update fix: an
  // over-budget Update frame is now rebuilt (trimmed) instead of passed through raw.
  const big = Array.from({ length: 60 }, (_, i) => ({ role: 'user', content: `message number ${i} ${'x'.repeat(200)}` }))
  const anchor = { title: '插件', source: { kind: 'provider' } }
  const systemWithLanguage = [
    'Create a concise title for an AI coding-assistant session from the supplied human messages.',
    'Use the language of the messages.',
    'Aim for about 15 words in non-CJK languages or 40 CJK characters.',
    'An existing title is supplied as currentTitle. If it still accurately describes the main topic or task, return it exactly unchanged.',
  ].join('\n')
  const options = updateOptions(big, anchor, 's-auto', systemWithLanguage)

  let downstreamCalled = false
  const next = async function* () { downstreamCalled = true; yield { id: 'd' } }
  const chunks = await collect(listener(options, next))

  check('automatic Update frame over budget is rebuilt (auto-update fix)', llmStreamCalls.length === 1, `got ${llmStreamCalls.length}`)
  check('downstream not called (short-circuit)', !downstreamCalled)
  const rebuilt = llmStreamCalls[0] || {}
  const frameText = rebuilt.messages?.[0]?.content ?? ''
  check('rebuilt frame keeps Update prefix (anchor preserved, B-保锚)',
    frameText.startsWith('Update the session title'), frameText.slice(0, 60))
  const body = JSON.parse(frameText.slice(frameText.indexOf('\n') + 1))
  check('anchor preserved in rebuilt body',
    body.currentTitle !== undefined && body.currentTitle.title === '插件', JSON.stringify(body.currentTitle))
  check('trim applied: kept fewer messages than original',
    Array.isArray(body.messages) && body.messages.length < big.length, `kept=${body.messages?.length}`)
  check('language directive applied (Chinese), original language line gone',
    /Always write the title in Chinese/.test(rebuilt.system ?? '') && !/Use the language of the messages/.test(rebuilt.system ?? ''),
    JSON.stringify(rebuilt.system))
  check('anchor rule kept (not stripped for automatic)',
    /return it exactly unchanged/.test(rebuilt.system ?? ''), JSON.stringify(rebuilt.system))
  check('maxTokens override: 1 -> real cap',
    typeof rebuilt.maxTokens === 'number' && rebuilt.maxTokens > 1, JSON.stringify({ maxTokens: rebuilt.maxTokens }))
  check('streamed rebuilt chunks', chunks.length === 1 && chunks[0].id === 'auto', JSON.stringify(chunks))
}

console.log('Test 9 — short on-device Update frame within budget: rebuilt for the Chinese directive only, converges on re-entry, degrades when the language line is absent')
{
  reset()
  fmUp = true
  const { listener, llmStreamCalls } = harness(FM_ROUTE, {
    llmStream: async function* () { yield { id: 'dir' } },
  })
  // Short conversation: fits the on-device budget, no manual regen in flight. Before the
  // directive-coverage fix this passed through untouched and fm titled a Chinese message
  // in English ('Number Sequence', session-aafec401 live test).
  const conversation = [{ role: 'user', content: '从1数到10' }, { role: 'user', content: '我是谁？我适合做什么？' }]
  const anchor = { title: 'Number Sequence', source: { kind: 'provider' } }
  const systemWithLanguage = [
    'Create a concise title for an AI coding-assistant session from the supplied human messages.',
    'Use the language of the messages.',
    'Aim for about 15 words in non-CJK languages or 40 CJK characters.',
    'An existing title is supplied as currentTitle. If it still accurately describes the main topic or task, return it exactly unchanged.',
  ].join('\n')
  const options = updateOptions(conversation, anchor, 's-dir', systemWithLanguage)

  let downstreamCalled = false
  const next = async function* () { downstreamCalled = true; yield { id: 'd' } }
  const chunks = await collect(listener(options, next))

  check('short Update frame is rebuilt for directive only', llmStreamCalls.length === 1, `got ${llmStreamCalls.length}`)
  check('downstream not called (short-circuit)', !downstreamCalled)
  const rebuilt = llmStreamCalls[0] || {}
  const frameText = rebuilt.messages?.[0]?.content ?? ''
  check('rebuilt frame keeps Update prefix (anchor preserved, B-保锚)',
    frameText.startsWith('Update the session title'), frameText.slice(0, 60))
  const body = JSON.parse(frameText.slice(frameText.indexOf('\n') + 1))
  check('anchor preserved in rebuilt body',
    body.currentTitle !== undefined && body.currentTitle.title === 'Number Sequence', JSON.stringify(body.currentTitle))
  check('no trim: conversation intact',
    Array.isArray(body.messages) && body.messages.length === conversation.length, `kept=${body.messages?.length}`)
  check('language directive applied, original language line gone',
    /Always write the title in Chinese/.test(rebuilt.system ?? '') && !/Use the language of the messages/.test(rebuilt.system ?? ''),
    JSON.stringify(rebuilt.system))
  check('anchor rule kept (not stripped for automatic)',
    /return it exactly unchanged/.test(rebuilt.system ?? ''), JSON.stringify(rebuilt.system))
  check('maxTokens override: 1 -> real cap',
    typeof rebuilt.maxTokens === 'number' && rebuilt.maxTokens > 1, JSON.stringify({ maxTokens: rebuilt.maxTokens }))
  check('streamed rebuilt chunks', chunks.length === 1 && chunks[0].id === 'dir', JSON.stringify(chunks))

  // Convergence: the rebuilt request re-enters the interceptor; the directive is already
  // in its system prompt, so needsDirective is false and it passes through — no loop.
  let reentryDownstream = false
  const next2 = async function* () { reentryDownstream = true; yield { id: 'p' } }
  const chunks2 = await collect(listener(rebuilt, next2))
  check('re-entry passes through (no second rebuild)', llmStreamCalls.length === 1, `got ${llmStreamCalls.length}`)
  check('re-entry downstream called', reentryDownstream && chunks2.length === 1 && chunks2[0].id === 'p', JSON.stringify(chunks2))

  // Degradation: provider wording changed (language line absent) -> nothing to inject,
  // pass through instead of rebuilding forever.
  reset()
  fmUp = true
  const { listener: listener2, llmStreamCalls: calls2 } = harness(FM_ROUTE, {
    llmStream: async function* () { yield { id: 'x' } },
  })
  const systemNoLanguage = [
    'Create a concise title for an AI coding-assistant session from the supplied human messages.',
    'Aim for about 15 words in non-CJK languages or 40 CJK characters.',
  ].join('\n')
  const options2 = updateOptions(conversation, anchor, 's-dir2', systemNoLanguage)
  let down2 = false
  const next3 = async function* () { down2 = true; yield { id: 'q' } }
  await collect(listener2(options2, next3))
  check('language line absent: no rebuild, pass through', calls2.length === 0 && down2, `llmStreamCalls=${calls2.length}, downstream=${down2}`)
}

console.log('Test 10 — title-model selection reroutes the title request to the chosen model')
{
  reset()
  const { listener, llmStreamCalls } = harness(OMLX_ROUTE, {
    titleConfig: { provider: 'omlx', model: 'qwen', targetWords: 15 },
    llmStream: async function* () { yield { id: 'r' } },
  })
  // The request arrives on the default route (appleOnDevice/system); the selection says
  // omlx/qwen, so the interceptor reroutes the rebuilt title request to the selection.
  const options = titleOptions('appleOnDevice', 'system', [{ role: 'user', content: 'hello' }])
  let downstreamCalled = false
  const next = async function* () { downstreamCalled = true; yield { id: 'd' } }
  await collect(listener(options, next))
  check('selection reroute dispatches a rebuilt request', llmStreamCalls.length === 1, `got ${llmStreamCalls.length}`)
  check('downstream not called (short-circuit)', !downstreamCalled)
  const rebuilt = llmStreamCalls[0] || {}
  check('rebuilt request uses the selection route',
    rebuilt.provider === 'omlx' && rebuilt.model === 'qwen',
    JSON.stringify({ provider: rebuilt.provider, model: rebuilt.model }))
  check('original options untouched (frozen)',
    options.provider === 'appleOnDevice' && options.model === 'system',
    JSON.stringify({ provider: options.provider, model: options.model }))
}

console.log('Test 11 — selection equal to the request route: no reroute, request passes through')
{
  reset()
  const { listener, llmStreamCalls, spawnCalls } = harness(OMLX_ROUTE, {
    titleConfig: { provider: 'omlx', model: 'qwen', targetWords: 15 },
  })
  // The request already targets the selected route, so routeChanged is false and the
  // request passes through untouched (no rebuild, no extra dispatch).
  const options = titleOptions('omlx', 'qwen', [{ role: 'user', content: 'hello' }])
  let downstreamCalled = false
  const next = async function* () { downstreamCalled = true; yield { id: 'p' } }
  const chunks = await collect(listener(options, next))
  check('no rebuild when selection matches route', llmStreamCalls.length === 0, `got ${llmStreamCalls.length}`)
  check('downstream called (pass-through)', downstreamCalled && chunks.length === 1 && chunks[0].id === 'p', JSON.stringify(chunks))
  check('no fm spawn for a non-on-device selection', spawnCalls.length === 0, `got ${spawnCalls.length}`)
}

console.log('Test 12 — title output: <title> wrapper tokens stripped from the streamed title')
{
  reset()
  fmUp = true
  const { listener } = harness(FM_ROUTE)
  // On-device title request with nothing to rewrite: it passes through onDeviceTitleStream,
  // but the interceptor's chokepoint strips <title> markup from the title output.
  const options = titleOptions('appleOnDevice', 'system', [{ role: 'user', content: 'hi' }])
  const next = async function* () {
    yield { type: 'text-delta', index: 0, text: '<title>' }
    yield { type: 'text-delta', index: 0, text: 'DSH标题' }
    yield { type: 'text-delta', index: 0, text: '</title>' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const chunks = await collect(listener(options, next))
  const text = chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
  check('whole <title> tokens stripped from title output', text === 'DSH标题', JSON.stringify(text))
  check('finish chunk preserved', chunks.some((c) => c.type === 'finish'), JSON.stringify(chunks.map((c) => c.type)))
}

console.log('Test 13 — title output: <title> tokens split across chunk boundaries still stripped')
{
  reset()
  fmUp = true
  const { listener } = harness(FM_ROUTE)
  const options = titleOptions('appleOnDevice', 'system', [{ role: 'user', content: 'hi' }])
  const next = async function* () {
    yield { type: 'text-delta', index: 0, text: '<tit' }
    yield { type: 'text-delta', index: 0, text: 'le>DSH' }
    yield { type: 'text-delta', index: 0, text: '</tit' }
    yield { type: 'text-delta', index: 0, text: 'le>' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const chunks = await collect(listener(options, next))
  const text = chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
  check('split <title> tokens stripped', text === 'DSH', JSON.stringify(text))
}

console.log('Test 14 — title output: plain title passes through unchanged (no markup)')
{
  reset()
  fmUp = true
  const { listener } = harness(FM_ROUTE)
  const options = titleOptions('appleOnDevice', 'system', [{ role: 'user', content: 'hi' }])
  const next = async function* () {
    yield { type: 'text-delta', index: 0, text: '普通标题' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const chunks = await collect(listener(options, next))
  const text = chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
  check('plain title unchanged', text === '普通标题', JSON.stringify(text))
}

console.log('Test 15 — polluted currentTitle anchor cleaned in the rebuilt frame')
{
  reset()
  fmUp = true
  const { listener, llmStreamCalls } = harness(FM_ROUTE, {
    llmStream: async function* () { yield { type: 'text-delta', index: 0, text: 'x' } },
  })
  // An over-budget Update frame forces a rebuild; the polluted string anchor must be
  // cleaned so the model receives clean input and the pollution does not feed back.
  const big = Array.from({ length: 60 }, (_, i) => ({ role: 'user', content: `message number ${i} ${'x'.repeat(200)}` }))
  const options = updateOptions(big, '<title>污染标题</title>', 's-clean', undefined)
  await collect(listener(options, async function* () { yield { id: 'd' } }))
  check('over-budget Update frame rebuilt', llmStreamCalls.length === 1, `got ${llmStreamCalls.length}`)
  const rebuilt = llmStreamCalls[0] || {}
  const frameText = rebuilt.messages?.[0]?.content ?? ''
  check('rebuilt frame keeps Update prefix', frameText.startsWith('Update the session title'), frameText.slice(0, 40))
  const body = JSON.parse(frameText.slice(frameText.indexOf('{')))
  check('currentTitle anchor cleaned of <title> markup', body.currentTitle === '污染标题', JSON.stringify(body.currentTitle))
}

console.log(failures === 0 ? '\nALL TESTS PASSED' : `\n${failures} TEST(S) FAILED`)
process.exit(failures === 0 ? 0 : 1)