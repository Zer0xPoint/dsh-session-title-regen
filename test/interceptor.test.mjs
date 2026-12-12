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
function harness(routes, { fmExecutable = '/usr/bin/fm', sessionTitle } = {}) {
  const spawnCalls = []
  const captured = []
  const commands = []
  const ctx = {
    on(event, fn) {
      captured.push({ event, fn })
      return () => {}
    },
    commands: { register(cmd) { commands.push(cmd) } },
    get(name) {
      if (name === 'configEditor') {
        return {
          configuration: () => [
            {
              inherited: { providers: routes },
              override: {},
            },
          ],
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
  }
  apply(ctx)
  const listener = captured.find((l) => l.event === 'llm/stream').fn
  return { listener, spawnCalls, commands }
}

function titleOptions(provider, model, conversation) {
  const frame =
    'Generate the session title from this JSON array of human messages:\n' +
    JSON.stringify(conversation)
  return { provider, model, messages: [{ role: 'user', content: frame }] }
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
  const { listener } = harness(FM_ROUTE)
  const big = Array.from({ length: 60 }, (_, i) => ({ role: 'user', content: `message number ${i} ${'x'.repeat(200)}` }))
  const options = titleOptions('appleOnDevice', 'system', big)
  const before = JSON.stringify(options.messages).length
  const next = async function* () {
    yield { id: 'z' }
  }
  await collect(listener(options, next))
  const after = JSON.stringify(options.messages).length
  check('over-budget conversation trimmed', after < before, `before=${before} after=${after}`)
  const frameText = options.messages[0].content
  const kept = JSON.parse(frameText.slice(frameText.indexOf('\n') + 1))
  check('trim keeps first + recent messages', Array.isArray(kept) && kept.length >= 1 && kept.length < big.length, `kept=${kept.length}`)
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
function updateOptions(conversation, currentTitle) {
  const frame =
    'Update the session title from this JSON object:\n' +
    JSON.stringify({ currentTitle, messages: conversation })
  return { provider: 'appleOnDevice', model: 'system', messages: [{ role: 'user', content: frame }] }
}

console.log('Test 6 — manual regen: Update frame downgraded to Generate (anchor dropped)')
{
  reset()
  fmUp = true
  // refresh stays pending so manualRegen stays set while we drive the interceptor.
  let resolveRefresh
  const refreshGate = new Promise((resolve) => { resolveRefresh = resolve })
  const sessionTitle = { refresh: () => refreshGate }
  const { listener, commands } = harness(FM_ROUTE, { sessionTitle })
  const regen = commands.find((c) => c.name === 'session-title-regen')
  check('regen command registered', regen !== undefined)

  const conversation = [{ role: 'user', content: 'hello' }]
  const anchor = { title: '插件', source: { kind: 'provider' } }
  const options = updateOptions(conversation, anchor)

  // Kick off the manual regen; the handler sets manualRegen synchronously.
  const invocation = { agent: { session: { id: 's1' } }, signal: new AbortController().signal }
  const regenPromise = regen.handler(invocation)

  const next = async function* () { yield { id: 't' } }
  await collect(listener(options, next))

  const frameText = options.messages[0].content
  check('frame downgraded to Generate prefix',
    frameText.startsWith('Generate the session title from this JSON array of human messages:\n'),
    frameText.slice(0, 60))
  const body = JSON.parse(frameText.slice(frameText.indexOf('\n') + 1))
  check('anchor dropped: body is bare message array',
    Array.isArray(body) && body.length === 1 && body[0].content === 'hello',
    JSON.stringify(body))

  resolveRefresh({ title: '新标题' })
  await regenPromise

  // After the regen settles the flag is cleared: a later Update frame passes through.
  const options2 = updateOptions(conversation, anchor)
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

console.log(failures === 0 ? '\nALL TESTS PASSED' : `\n${failures} TEST(S) FAILED`)
process.exit(failures === 0 ? 0 : 1)