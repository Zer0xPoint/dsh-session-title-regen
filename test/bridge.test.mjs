/**
 * Unit tests for the settings bridge (describe / select routes).
 *
 * Drives the bridge route handlers registered by apply() with a mocked context
 * (webServer / configEditor / llm), so the route gating, the model listing, and the
 * selection persistence all run for real without a live DSH or a live HTTP server.
 *
 * Run: DSH_TITLE_REGEN_NO_DIAG=1 ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" test/bridge.test.mjs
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

/**
 * Build a fake IncomingMessage. The body is delivered on a microtask once the `end`
 * listener is attached (readJsonBody attaches `data` first), so the handler receives it
 * through the same stream interface the real web server uses.
 */
function makeRequest({ method = 'POST', host = '127.0.0.1:62119', origin, secFetchSite, remoteAddress = '127.0.0.1', body } = {}) {
  const headers = { host }
  if (origin !== undefined) headers.origin = origin
  if (secFetchSite !== undefined) headers['sec-fetch-site'] = secFetchSite
  const dataListeners = []
  const endListeners = []
  let fired = false
  const fire = () => {
    if (fired) return
    fired = true
    if (body !== undefined) for (const fn of dataListeners) fn(body)
    for (const fn of endListeners) fn()
  }
  return {
    method,
    headers,
    socket: { remoteAddress, localAddress: '127.0.0.1' },
    on(event, fn) {
      if (event === 'data') dataListeners.push(fn)
      else if (event === 'end') {
        endListeners.push(fn)
        process.nextTick(fire)
      }
    },
  }
}

function makeResponse() {
  const res = {
    statusCode: undefined,
    headers: undefined,
    body: undefined,
    writeHead(status, headers) { res.statusCode = status; res.headers = headers },
    end(payload) { res.body = payload },
  }
  return res
}

/**
 * Build a mocked ctx whose webServer captures registered routes. Returns the routes plus
 * the configEditor.edit calls (for verifying select persistence).
 */
function harness({ titleConfig = { provider: 'appleOnDevice', model: 'system', targetWords: 15 }, rows, providers = [], modelsByProvider = {}, editCalls = [] } = {}) {
  // `rows` lets a test drive multiple configuration() rows (with real loader entries);
  // without it, a single entry-less row backed by `titleConfig` is used.
  const configRows = rows ?? [{ entry: undefined, inherited: titleConfig, override: {} }]
  const routes = []
  const ctx = {
    on() { return () => {} },
    commands: { register() {} },
    inject(services, cb) {
      const sctx = {
        get: (name) => ctx.get(name),
        effect: (fn) => {
          const dispose = fn()
          return typeof dispose === 'function' ? dispose : () => {}
        },
        inject: ctx.inject,
      }
      cb(sctx)
    },
    get(name) {
      if (name === 'configEditor') {
        return {
          configuration: () => configRows.map((r) => ({ entry: r.entry, inherited: r.inherited, override: r.override ?? {} })),
          edit: async (entry, change) => {
            // Mirror configEditor.replaceConfig: change(current, inherited) derives the new
            // config; capture the target entry and the derived config so tests can verify
            // which row was written and what was persisted.
            const row = configRows.find((r) => r.entry === entry) ?? configRows[0]
            editCalls.push({ entry, config: change({}, row.inherited) })
          },
        }
      }
      if (name === 'webServer') {
        return { register(route) { routes.push(route); return () => {} } }
      }
      return undefined
    },
    llm: {
      listProviders() { return providers },
      listModels(provider) { return modelsByProvider[provider] ?? [] },
    },
  }
  apply(ctx)
  return { routes, editCalls }
}

function routeByPath(routes, path) {
  return routes.find((r) => r.path === path)
}

/* ------------------------------------------------------------------ tests */

const DESCRIBE = '/api/dsh-session-title-regen/describe'
const SELECT = '/api/dsh-session-title-regen/select'

console.log('Test 1 — describe returns the current selection and the routable model list')
{
  const { routes } = harness({
    titleConfig: { provider: 'omlx', model: 'qwen', targetWords: 15 },
    providers: [{ id: 'omlx', name: 'omlx' }, { id: 'appleOnDevice', name: 'Apple on-device' }],
    modelsByProvider: { omlx: [{ id: 'qwen', name: 'Qwen3' }], appleOnDevice: [{ id: 'system', name: 'System' }] },
  })
  const describe = routeByPath(routes, DESCRIBE)
  check('describe route registered', describe !== undefined)
  const req = makeRequest()
  const res = makeResponse()
  await describe.handler(req, res)
  check('describe responds 200', res.statusCode === 200, String(res.statusCode))
  const data = JSON.parse(res.body)
  check('describe echoes the selection',
    data.selection?.provider === 'omlx' && data.selection?.model === 'qwen',
    JSON.stringify(data.selection))
  check('describe lists models with provider metadata',
    Array.isArray(data.models) && data.models.length === 2 &&
    data.models.some((m) => m.provider === 'omlx' && m.model === 'qwen' && m.providerName === 'omlx' && m.modelName === 'Qwen3'),
    JSON.stringify(data.models))
}

console.log('Test 2 — select persists the chosen provider/model onto the title config entry')
{
  const { routes, editCalls } = harness({
    titleConfig: { provider: 'appleOnDevice', model: 'system', targetWords: 15 },
  })
  const select = routeByPath(routes, SELECT)
  check('select route registered', select !== undefined)
  const req = makeRequest({ body: JSON.stringify({ provider: 'omlx', model: 'qwen' }) })
  const res = makeResponse()
  await select.handler(req, res)
  check('select responds 200', res.statusCode === 200, String(res.statusCode))
  check('select reports ok', JSON.parse(res.body).ok === true, res.body)
  check('configEditor.edit called once', editCalls.length === 1, `got ${editCalls.length}`)
  const next = editCalls[0]?.config || {}
  check('persisted config carries the new provider/model',
    next.provider === 'omlx' && next.model === 'qwen',
    JSON.stringify({ provider: next.provider, model: next.model }))
  check('persisted config restates other fields (targetWords kept)',
    next.targetWords === 15, JSON.stringify({ targetWords: next.targetWords }))
}

console.log('Test 3 — cross-site request is rejected (confused deputy)')
{
  const { routes } = harness()
  const describe = routeByPath(routes, DESCRIBE)
  const req = makeRequest({ origin: 'https://evil.example', secFetchSite: 'cross-site' })
  const res = makeResponse()
  await describe.handler(req, res)
  check('cross-site describe rejected 403', res.statusCode === 403, String(res.statusCode))
}

console.log('Test 4 — non-POST request is rejected')
{
  const { routes } = harness()
  const describe = routeByPath(routes, DESCRIBE)
  const req = makeRequest({ method: 'GET' })
  const res = makeResponse()
  await describe.handler(req, res)
  check('GET describe rejected 405', res.statusCode === 405, String(res.statusCode))
}

console.log('Test 5 — select without provider/model is rejected')
{
  const { routes, editCalls } = harness()
  const select = routeByPath(routes, SELECT)
  const req = makeRequest({ body: JSON.stringify({ provider: 'omlx' }) })
  const res = makeResponse()
  await select.handler(req, res)
  check('select missing model rejected 400', res.statusCode === 400, String(res.statusCode))
  check('no config write on invalid select', editCalls.length === 0, `got ${editCalls.length}`)
}

console.log('Test 6 — select writes to the live first-prompt row matched by module name (no provider/model yet)')
{
  const entry = { options: { id: 'session-title-llm', name: '@deepseek-ai/dsh-session-title-first-prompt-llm' } }
  const { routes, editCalls } = harness({
    rows: [{
      entry,
      inherited: { targetWords: 5, targetCjkCharacters: 10, maxInputBytes: 4096, maxOutputTokens: 4096, timeoutMs: 60000 },
      override: {},
    }],
    providers: [{ id: 'omlx', name: 'omlx' }],
    modelsByProvider: { omlx: [{ id: 'qwen', name: 'Qwen3' }] },
  })
  const describe = routeByPath(routes, DESCRIBE)
  const dres = makeResponse()
  await describe.handler(makeRequest(), dres)
  check('describe returns no selection when the row has no provider/model',
    JSON.parse(dres.body).selection === undefined, JSON.stringify(JSON.parse(dres.body).selection))
  const select = routeByPath(routes, SELECT)
  const res = makeResponse()
  await select.handler(makeRequest({ body: JSON.stringify({ provider: 'omlx', model: 'qwen' }) }), res)
  check('select responds 200 on the name-matched row', res.statusCode === 200, String(res.statusCode))
  check('configEditor.edit called once', editCalls.length === 1, `got ${editCalls.length}`)
  check('edit targets the first-prompt row', editCalls[0]?.entry === entry)
  const next = editCalls[0]?.config || {}
  check('persisted config carries the new provider/model',
    next.provider === 'omlx' && next.model === 'qwen', JSON.stringify({ provider: next.provider, model: next.model }))
  check('persisted config restates targetWords', next.targetWords === 5, JSON.stringify({ targetWords: next.targetWords }))
  check('persisted config restates targetCjkCharacters', next.targetCjkCharacters === 10, JSON.stringify({ targetCjkCharacters: next.targetCjkCharacters }))
}

console.log('Test 7 — select still matches the legacy optional-session-title-all-prompts row id')
{
  // Name is not a title-provider module, so only the legacy id can match: isolates the id fallback.
  const entry = { options: { id: 'optional-session-title-all-prompts', name: 'unrelated-plugin' } }
  const { routes, editCalls } = harness({
    rows: [{ entry, inherited: { provider: 'appleOnDevice', model: 'system' }, override: {} }],
  })
  const select = routeByPath(routes, SELECT)
  const res = makeResponse()
  await select.handler(makeRequest({ body: JSON.stringify({ provider: 'omlx', model: 'qwen' }) }), res)
  check('select responds 200 on the legacy-id row', res.statusCode === 200, String(res.statusCode))
  check('edit targets the legacy row', editCalls[0]?.entry === entry)
}

console.log('Test 8 — an unrelated config row (no title-length target) is never matched')
{
  const entry = { options: { id: 'some-plugin', name: 'some-plugin' } }
  const { routes, editCalls } = harness({
    rows: [{ entry, inherited: { provider: 'omlx', model: 'qwen' }, override: {} }],
  })
  const describe = routeByPath(routes, DESCRIBE)
  const dres = makeResponse()
  await describe.handler(makeRequest(), dres)
  check('describe returns no selection for a non-title row',
    JSON.parse(dres.body).selection === undefined, JSON.stringify(JSON.parse(dres.body).selection))
  const select = routeByPath(routes, SELECT)
  const res = makeResponse()
 await select.handler(makeRequest({ body: JSON.stringify({ provider: 'omlx', model: 'qwen' }) }), res)
  check('select responds 500 when no title row exists', res.statusCode === 500, String(res.statusCode))
  check('no config write for a non-title row', editCalls.length === 0, `got ${editCalls.length}`)
}

console.log(failures === 0 ? '\nALL TESTS PASSED' : `\n${failures} TEST(S) FAILED`)
process.exit(failures === 0 ? 0 : 1)
