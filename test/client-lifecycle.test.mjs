/**
 * Client lifecycle regression test for dsh-session-title-regen (client.js).
 *
 * Reproduces the DSH 0.3.0-rc.1 client-module replace cycle: the module system
 * (dsh-client-modules entries.ts replace()) disposes the plugin fiber and
 * re-imports the module code when the boot manifest revision changes. Service
 * state (locale dictionaries, slot registrations) outlives the fiber, and
 * locale.register throws on a duplicate (ns, locale) occupant
 * (dsh-client-locale src/client/index.ts L419-423), so registrations not tied
 * to the fiber lifecycle collide on re-activation.
 *
 * The fake services below mirror those real semantics: duplicate throw, and
 * effect cleanups running LIFO on fiber disposal. The shipped dictionaries use a
 * content-derived namespace (FNV-1a hash of the dictionary content), so a stale
 * occupant left by pre-fix code under the legacy 'sessionTitleRegen' never
 * collides (Test 3 Case A/B), and a same-content re-registration that outran its
 * disposer is tolerated as a safety net (Test 3 Case C).
 *
 * Run: node test/client-lifecycle.test.mjs
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const root = dirname(dirname(fileURLToPath(import.meta.url)))

// --- Fake service state shared across fiber activations (like the real services) ---

function createServiceState() {
  return {
    dicts: new Map(), // ns -> Map(localeKey -> dict)
    slots: new Map(), // registration id -> { spec, component }
    injections: [],   // active slot injections: { key, effect, dispose }
    calls: [],        // remote.commands.execute log
  }
}

function createCtx(state) {
  return {
    locale: {
      // Mirrors dsh-client-locale register(): duplicate (ns, locale) throws.
      register(ns, localeOrDicts, dict) {
        const pairs = typeof localeOrDicts === 'string'
          ? [[localeOrDicts, dict]]
          : Object.entries(localeOrDicts)
        let locales = state.dicts.get(ns)
        if (!locales) {
          locales = new Map()
          state.dicts.set(ns, locales)
        }
        for (const [locale] of pairs) {
          if (locales.has(locale.toLowerCase())) {
            throw new Error(`locale namespace "${ns}" already has locale "${locale}"`)
          }
        }
        for (const [locale, entries] of pairs) locales.set(locale.toLowerCase(), entries)
        return () => {
          for (const [locale] of pairs) locales.delete(locale.toLowerCase())
        }
      },
      bind(ns) {
        return (key) => state.dicts.get(ns)?.get('zh')?.[key] ?? key
      },
    },
    effect(fn, label) {
      const cleanup = fn()
      effectLog.push({ cleanup, label })
    },
    slots: {
      inject(key, callback) {
        const effect = callback() // registration disposer returned as the injection effect
        const record = { key, effect }
        state.injections.push(record)
        return () => {
          const at = state.injections.indexOf(record)
          if (at >= 0) state.injections.splice(at, 1)
          if (typeof effect === 'function') effect() // injection disposal cascades to the registration
        }
      },
      register(spec, component) {
        // Key by id when present, else by key (plugins.bundle.config is keyed by the
        // bundle package name) or name, so every registration is individually addressable.
        const key = spec.id ?? spec.key ?? spec.name
        state.slots.set(key, { spec, component })
        return () => state.slots.delete(key)
      },
    },
    remote: {
      commands: {
        execute(sessionId, command, args) {
          state.calls.push({ sessionId, command, args })
          return Promise.resolve({ result: { kind: 'ok' } })
        },
      },
    },
  }
}

// Per-activation effect cleanups (cordis runs them LIFO on fiber disposal).
const effectLog = []

function disposeFiber() {
  for (let i = effectLog.length - 1; i >= 0; i--) effectLog[i].cleanup?.()
  effectLog.length = 0
}

// The shipped dictionaries live under a content-derived namespace
// (sessionTitleRegen@<hash>). Discover it instead of hard-coding the hash: find
// the namespace whose zh dictionary carries the settings-card key `titleModel`.
// A legacy zombie under base 'sessionTitleRegen' only has `regenerateTitle`, so
// this is unambiguous.
function findPluginNs(state) {
  for (const [ns, locales] of state.dicts) {
    const zh = locales.get('zh')
    if (zh && 'titleModel' in zh) return ns
  }
  return undefined
}

// --- Load the shipped client.js through a fake module loader ---

function loadPlugin() {
  const src = readFileSync(join(root, 'client.js'), 'utf8')
  let definition = null
  const fakeWindow = {
    __ModuleLoader__: {
      load(def) { definition = def },
    },
  }
  new Function('window', src)(fakeWindow)
  assert.ok(definition, 'client.js must register a module factory')
  assert.equal(definition.id, 'dsh-session-title-regen')
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
  }
  return definition.factory((id) => {
    assert.equal(id, 'react', 'react must come from the browser module table')
    return react
  })
}

// --- Test 1 (negative control): the legacy pattern reproduces the throw ---

{
  const legacyApply = (ctx) => {
    ctx.locale.register('sessionTitleRegen', 'zh', { regenerateTitle: '重新生成会话标题' })
    ctx.locale.register('sessionTitleRegen', 'en', { regenerateTitle: 'Regenerate session title' })
  }
  const state = createServiceState()
  legacyApply(createCtx(state))
  assert.throws(
    () => legacyApply(createCtx(state)),
    /locale namespace "sessionTitleRegen" already has locale "zh"/,
    'legacy registration must collide on re-activation (negative control)',
  )
  console.log('Test 1 OK: legacy direct-register pattern reproduces the duplicate-locale throw')
}

// --- Test 2: shipped client.js survives repeated dispose -> re-import cycles ---

{
  const plugin = loadPlugin()
  assert.deepEqual(plugin.inject, ['slots', 'locale', 'remote', 'remote.commands'])

  const state = createServiceState()
  const cycles = 3
  let ns = null
  for (let cycle = 1; cycle <= cycles; cycle++) {
    plugin.apply(createCtx(state)) // must not throw on any cycle

    // The content-derived namespace must be stable across cycles (identical content).
    const current = findPluginNs(state)
    assert.ok(current, `cycle ${cycle}: plugin dictionary namespace discoverable`)
    if (ns === null) ns = current
    assert.equal(current, ns, `cycle ${cycle}: namespace is stable (content-derived)`)

    // Dictionaries registered in both locales, single occupant each.
    const zh = state.dicts.get(ns)?.get('zh')
    assert.ok(zh, `cycle ${cycle}: zh dictionary present`)
    assert.equal(zh.regenerateTitle, '重新生成会话标题')
    const en = state.dicts.get(ns)?.get('en')
    assert.ok(en, `cycle ${cycle}: en dictionary present`)
    assert.equal(en.regenerateTitle, 'Regenerate session title')
    assert.equal(zh.titleModel, '标题模型', `cycle ${cycle}: zh dictionary carries the settings-card strings`)
    assert.equal(en.titleModel, 'Title model', `cycle ${cycle}: en dictionary carries the settings-card strings`)

    // Menu item registered once with the stable id and order; the settings card is
    // registered once under the bundle package name.
    const entry = state.slots.get('session-title-regen')
    assert.ok(entry, `cycle ${cycle}: menu item registered`)
    assert.equal(state.slots.size, 2, `cycle ${cycle}: menu item + settings card, no duplicates`)
    assert.equal(entry.spec.order, 500)
    assert.equal(state.injections.length, 2, `cycle ${cycle}: exactly two slot injections`)

    // Settings card: keyed by the bundle package name; the summary view renders nothing,
    // the detail view renders the title-model card.
    const card = state.slots.get('dsh-session-title-regen')
    assert.ok(card, `cycle ${cycle}: settings card registered`)
    assert.equal(card.spec.key, 'dsh-session-title-regen')
    assert.equal(card.component({ view: 'summary' }), null, 'summary view renders nothing')
    const detail = card.component({ view: 'detail' })
    assert.ok(detail && typeof detail.type === 'function', 'detail view renders the title-model card')

    // The component renders a menuitem button and dispatches the host command.
    const menuCloseCalls = []
    const element = entry.component({
      sessionId: 'sess-1',
      useMenuOpenState: () => [false, (value) => menuCloseCalls.push(value)],
    })
    assert.equal(element.type, 'button')
    assert.equal(element.props.type, 'button')
    assert.equal(element.props.role, 'menuitem')
    assert.equal(element.children[0], '重新生成会话标题', 'label follows the active locale')
    element.props.onClick()
    assert.deepEqual(menuCloseCalls, [false], 'click closes the menu first')
    assert.deepEqual(state.calls.at(-1), {
      sessionId: 'sess-1',
      command: '/session-title-regen',
      args: [],
    })

    // Fiber disposal (the replace cycle's tearDownEntryFiber) removes everything.
    disposeFiber()
    assert.equal(state.dicts.get(ns)?.size ?? 0, 0,
      `cycle ${cycle}: dispose must remove the dictionaries`)
    assert.equal(state.injections.length, 0, `cycle ${cycle}: dispose must remove the injection`)
    assert.equal(state.slots.size, 0, `cycle ${cycle}: dispose must remove the registration`)
  }
  console.log(`Test 2 OK: ${cycles} dispose/re-import cycles, no duplicate-locale throw, clean teardown each cycle`)
}

// --- Test 3: content-derived namespace isolates stale occupants; tolerance is a safety net ---

{
  const plugin = loadPlugin()

  // Case A: both locales stale under the LEGACY namespace — pre-fix code registered
  // zh+en without a disposer and its fiber was torn down. The content-derived namespace
  // differs, so the shipped code activates cleanly; the zombie is left untouched and
  // survives disposal.
  const stateA = createServiceState()
  const legacyA = createCtx(stateA)
  legacyA.locale.register('sessionTitleRegen', 'zh', { regenerateTitle: '重新生成会话标题' })
  legacyA.locale.register('sessionTitleRegen', 'en', { regenerateTitle: 'Regenerate session title' })
  plugin.apply(createCtx(stateA)) // must not throw: the zombie sits in a different namespace
  const nsA = findPluginNs(stateA)
  assert.ok(nsA, 'Case A: plugin dictionary namespace discoverable')
  assert.notEqual(nsA, 'sessionTitleRegen', 'Case A: plugin namespace differs from the legacy zombie namespace')
  assert.equal(stateA.dicts.get('sessionTitleRegen').get('zh').titleModel, undefined,
    'Case A: zombie left untouched (no settings-card keys)')
  assert.equal(stateA.dicts.get(nsA).get('zh').titleModel, '标题模型',
    'Case A: plugin dictionary carries the full content')
  assert.ok(stateA.slots.has('session-title-regen'), 'Case A: menu registers alongside the zombie')
  disposeFiber()
  assert.equal(stateA.dicts.get(nsA)?.size ?? 0, 0, 'Case A: plugin dictionary removed on dispose')
  assert.equal(stateA.dicts.get('sessionTitleRegen').size, 2, 'Case A: zombie survives disposal (no disposer)')
  plugin.apply(createCtx(stateA)) // re-activation must still succeed (self-heal converges)
  assert.ok(findPluginNs(stateA), 'Case A: dictionary re-registers on the next cycle')

  // Case B: partial stale state — only zh under the legacy namespace. The plugin still
  // registers both locales under its own namespace.
  const stateB = createServiceState()
  const legacyB = createCtx(stateB)
  legacyB.locale.register('sessionTitleRegen', 'zh', { regenerateTitle: '重新生成会话标题' })
  plugin.apply(createCtx(stateB))
  const nsB = findPluginNs(stateB)
  assert.ok(nsB, 'Case B: plugin dictionary namespace discoverable')
  assert.equal(stateB.dicts.get('sessionTitleRegen').get('zh').titleModel, undefined,
    'Case B: zombie zh untouched')
  assert.equal(stateB.dicts.get('sessionTitleRegen').get('en'), undefined,
    'Case B: zombie has no en')
  assert.ok(stateB.dicts.get(nsB).get('zh'), 'Case B: plugin registers zh under its own namespace')
  assert.ok(stateB.dicts.get(nsB).get('en'), 'Case B: plugin registers en alongside')
  disposeFiber()
  assert.ok(stateB.dicts.get('sessionTitleRegen').get('zh'), 'Case B: zombie zh survives disposal')
  assert.equal(stateB.dicts.get(nsB)?.size ?? 0, 0, 'Case B: plugin dictionary removed on dispose')

  // Case C: a same-content re-registration that outran its disposer is tolerated (the
  // safety net). Apply twice on one state without disposing: the second registration
  // collides with identical content and must not throw.
  const stateC = createServiceState()
  plugin.apply(createCtx(stateC))
  const nsC = findPluginNs(stateC)
  assert.ok(nsC, 'Case C: plugin dictionary namespace discoverable')
  plugin.apply(createCtx(stateC)) // identical content -> duplicate -> tolerated, no throw
  assert.equal(stateC.dicts.get(nsC).get('zh').titleModel, '标题模型',
    'Case C: dictionary intact after a tolerated duplicate')

  console.log('Test 3 OK: content-derived namespace isolates zombies (full and partial); same-content tolerance converges')
}

console.log('client-lifecycle: all tests passed')