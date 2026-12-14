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
 * effect cleanups running LIFO on fiber disposal. Test 3 covers the migration
 * case: a stale occupant left by pre-fix code (no disposer) is tolerated so
 * the plugin self-heals without a page reload.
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
        state.slots.set(spec.id, { spec, component })
        return () => state.slots.delete(spec.id)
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
  for (let cycle = 1; cycle <= cycles; cycle++) {
    plugin.apply(createCtx(state)) // must not throw on any cycle

    // Dictionaries registered in both locales, single occupant each.
    const zh = state.dicts.get('sessionTitleRegen')?.get('zh')
    assert.ok(zh, `cycle ${cycle}: zh dictionary present`)
    assert.equal(zh.regenerateTitle, '重新生成会话标题')
    const en = state.dicts.get('sessionTitleRegen')?.get('en')
    assert.ok(en, `cycle ${cycle}: en dictionary present`)
    assert.equal(en.regenerateTitle, 'Regenerate session title')

    // Menu item registered exactly once with the stable id and order.
    const entry = state.slots.get('session-title-regen')
    assert.ok(entry, `cycle ${cycle}: menu item registered`)
    assert.equal(state.slots.size, 1, `cycle ${cycle}: no duplicate registrations`)
    assert.equal(entry.spec.order, 500)
    assert.equal(state.injections.length, 1, `cycle ${cycle}: exactly one slot injection`)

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
    assert.equal(state.dicts.get('sessionTitleRegen')?.size ?? 0, 0,
      `cycle ${cycle}: dispose must remove the dictionaries`)
    assert.equal(state.injections.length, 0, `cycle ${cycle}: dispose must remove the injection`)
    assert.equal(state.slots.size, 0, `cycle ${cycle}: dispose must remove the registration`)
  }
  console.log(`Test 2 OK: ${cycles} dispose/re-import cycles, no duplicate-locale throw, clean teardown each cycle`)
}

// --- Test 3: stale occupant from a pre-fix cycle is tolerated (self-heal) ---

{
  const plugin = loadPlugin()

  // Case A: both locales stale — pre-fix code registered zh+en and its fiber
  // was disposed without removing them. The shipped code must activate anyway.
  const stateA = createServiceState()
  const legacyA = createCtx(stateA)
  legacyA.locale.register('sessionTitleRegen', 'zh', { regenerateTitle: '重新生成会话标题' })
  legacyA.locale.register('sessionTitleRegen', 'en', { regenerateTitle: 'Regenerate session title' })
  plugin.apply(createCtx(stateA)) // must not throw despite stale occupants
  assert.equal(stateA.dicts.get('sessionTitleRegen').get('zh').regenerateTitle, '重新生成会话标题')
  assert.equal(stateA.dicts.get('sessionTitleRegen').get('en').regenerateTitle, 'Regenerate session title')
  assert.ok(stateA.slots.has('session-title-regen'), 'menu registers despite stale dictionaries')
  disposeFiber()
  // Stale entries carry no disposers: they survive disposal, and the next
  // activation must still succeed (the self-heal loop converges).
  assert.equal(stateA.dicts.get('sessionTitleRegen').size, 2)
  assert.equal(stateA.slots.size, 0, 'menu injection removed on dispose')
  plugin.apply(createCtx(stateA))
  assert.ok(stateA.slots.has('session-title-regen'), 'menu re-registers on the next cycle')

  // Case B: partial stale state — only zh present. en must still register.
  const stateB = createServiceState()
  const legacyB = createCtx(stateB)
  legacyB.locale.register('sessionTitleRegen', 'zh', { regenerateTitle: '重新生成会话标题' })
  plugin.apply(createCtx(stateB))
  assert.ok(stateB.dicts.get('sessionTitleRegen').get('zh'), 'stale zh kept in place')
  assert.ok(stateB.dicts.get('sessionTitleRegen').get('en'), 'en registers alongside stale zh')
  disposeFiber()
  assert.ok(stateB.dicts.get('sessionTitleRegen').get('zh'), 'stale zh survives disposal')
  assert.equal(stateB.dicts.get('sessionTitleRegen').get('en'), undefined, 'fresh en entry removed on disposal')

  console.log('Test 3 OK: stale occupants tolerated (full and partial), self-heal converges')
}

console.log('client-lifecycle: all tests passed')