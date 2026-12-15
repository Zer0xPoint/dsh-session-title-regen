/**
 * Client half of dsh-session-title-regen.
 *
 * Two surfaces:
 *  - A "Regenerate session title" row in every session's right-click menu
 *    (sidebar.workspaces.session.menu.item, rendered before the built-in Archive
 *    action) that executes the host /session-title-regen command for that session.
 *    Feedback is silent: the refreshed sidebar title is the signal; failures are
 *    logged to the console only.
 *  - A settings card (plugins.bundle.config) with a title-model selector: it reads the
 *    current selection and the routable model list from the host bridge
 *    (api/dsh-session-title-regen/describe) and persists a pick via .../select. The
 *    choice applies to automatic and manual titling alike — the host interceptor
 *    reroutes title requests to it.
 *
 * Registrations are fiber-lifecycle bound (required since DSH 0.3.0-rc.1): the client
 * module system tears the fiber down and re-imports this module on every profile
 * recomposition that changes the module revision. Service state outlives the fiber, and
 * locale.register throws on a duplicate (ns, locale) occupant, so the dictionaries and
 * every slot injection are tied to the fiber with ctx.effect: disposal removes them,
 * re-activation re-registers cleanly. The dictionary namespace is derived from the
 * dictionary content (FNV-1a hash): identical content always maps to the same namespace,
 * and any content change yields a fresh one. A stale occupant left by a pre-fix cycle
 * (the legacy 'sessionTitleRegen', registered without a disposer) therefore never
 * collides with the content-derived namespace, and a re-activation with changed text
 * self-heals without a page reload. The duplicate tolerance below is only a safety net
 * for a same-content re-registration that outran its disposer.
 */
window.__ModuleLoader__.load({
  id: 'dsh-session-title-regen',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const dictionaries = {
      zh: {
        regenerateTitle: '重新生成会话标题',
        titleModel: '标题模型',
        titleModelHint: '选择生成会话标题所用的模型；自动标题与手动重生成都会使用该模型。',
        titleModelLoading: '加载中…',
        titleModelSaveError: '保存失败',
        titleModelRetry: '重试',
      },
      en: {
        regenerateTitle: 'Regenerate session title',
        titleModel: 'Title model',
        titleModelHint: 'Choose the model used to generate session titles; automatic titles and manual regeneration both use it.',
        titleModelLoading: 'Loading…',
        titleModelSaveError: 'Save failed',
        titleModelRetry: 'Retry',
      },
    }
    /** FNV-1a 32-bit hash: the namespace identity follows the dictionary content. */
    function contentHash(text) {
      let hash = 0x811c9dc5
      for (let i = 0; i < text.length; i++) {
        hash ^= text.charCodeAt(i)
        hash = Math.imul(hash, 0x01000193) >>> 0
      }
      return hash.toString(16)
    }
    // Content-derived namespace: identical content always maps to the same namespace
    // (so duplicate registrations are genuinely identical and tolerable), and any content
    // change yields a fresh namespace. A stale occupant under the legacy 'sessionTitleRegen'
    // can never block or corrupt a re-activation.
    const NS = `sessionTitleRegen@${contentHash(JSON.stringify(dictionaries))}`
    const BRIDGE = 'api/dsh-session-title-regen'

    /**
     * The settings card: a title-model selector. Loads the current selection and the
     * routable model list from the host bridge, groups models by provider, and persists
     * a pick. The host interceptor applies the selection to automatic and manual titling
     * alike, so this card is the single control for the title model.
     */
    function TitleModelCard({ t }) {
      const [state, setState] = React.useState({
        loading: true, selection: undefined, models: [], error: undefined, saving: false,
      })
      const [reloadNonce, setReloadNonce] = React.useState(0)
      React.useEffect(() => {
        let cancelled = false
        let timer
        // The bridge routes register when the host plugin applies; during a host reload
        // window the shared /api channel answers plain-text "not found" (HTTP 404) until
        // the exact routes are re-registered. Retry those transient failures with backoff;
        // definitive responses (400/401/403/405) surface immediately.
        const load = (attempt) => {
          fetch(new URL(`${BRIDGE}/describe`, document.baseURI), { method: 'POST' })
            .then((res) => {
              if (!res.ok) {
                const err = new Error(`bridge describe: HTTP ${res.status}`)
                err.status = res.status
                throw err
              }
              return res.json()
            })
            .then((data) => {
              if (!cancelled) {
                setState({ loading: false, selection: data.selection, models: data.models || [], error: undefined, saving: false })
              }
            })
            .catch((err) => {
              if (cancelled) return
              const status = err?.status
              const retryable = status === undefined || status === 404 || status >= 500
              if (retryable && attempt < 3) {
                timer = setTimeout(() => load(attempt + 1), 600 * (attempt + 1))
              } else {
                setState({ loading: false, selection: undefined, models: [], error: String(err?.message ?? err), saving: false })
              }
            })
        }
        load(0)
        return () => { cancelled = true; clearTimeout(timer) }
      }, [reloadNonce])

      const save = (provider, model) => {
        const previous = state.selection
        setState((s) => ({ ...s, saving: true, error: undefined }))
        fetch(new URL(`${BRIDGE}/select`, document.baseURI), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ provider, model }),
        })
          .then((res) => {
            if (!res.ok) throw new Error(`bridge select: HTTP ${res.status}`)
            return res.json()
          })
          .then((data) => setState((s) => data.ok
            ? { ...s, saving: false, selection: { provider, model }, error: undefined }
            : { ...s, saving: false, selection: previous, error: data.error || t('titleModelSaveError') }))
          .catch((err) => setState((s) => ({ ...s, saving: false, selection: previous, error: String(err?.message ?? err) })))
      }

      if (state.loading) return h('p', null, t('titleModelLoading'))

      // Group models by provider for <optgroup>. Option values are indices into the flat
      // model list, so the selected value never depends on a separator that could collide
      // with a provider or model id.
      const groups = []
      const byProvider = new Map()
      for (const model of state.models) {
        let group = byProvider.get(model.provider)
        if (!group) {
          group = { name: model.providerName || model.provider, items: [] }
          byProvider.set(model.provider, group)
          groups.push(group)
        }
        group.items.push(model)
      }
      const selected = state.selection
        ? state.models.findIndex((m) => m.provider === state.selection.provider && m.model === state.selection.model)
        : -1

      return h('div', { className: 'dsh-session-title-regen-config' },
        h('label', null, t('titleModel')),
        h('p', null, t('titleModelHint')),
        h('select', {
          value: selected >= 0 ? String(selected) : '',
          disabled: state.saving,
          onChange: (event) => {
            const model = state.models[Number(event.target.value)]
            if (model) save(model.provider, model.model)
          },
        },
          groups.map((group, groupIndex) => h('optgroup', { key: groupIndex, label: group.name },
            group.items.map((model) => h('option', {
              key: `${model.provider}/${model.model}`,
              value: String(state.models.indexOf(model)),
            }, model.modelName || model.model)))),
        ),
        state.error ? h('div', { className: 'dsh-session-title-regen-error' },
          h('p', null, state.error),
          h('button', {
            type: 'button',
            onClick: () => {
              setState((s) => ({ ...s, loading: true, error: undefined }))
              setReloadNonce((n) => n + 1)
            },
          }, t('titleModelRetry')),
        ) : null,
      )
    }

    return {
      inject: ['slots', 'locale', 'remote', 'remote.commands'],
      apply(ctx) {
        // Fiber-lifecycle-bound registration. A duplicate (ns, locale) occupant means a
        // prior registration with identical content outran its disposer (the namespace is
        // content-derived, so identical content always maps here); keep it rather than
        // failing the whole activation.
        ctx.effect(() => {
          const disposers = []
          for (const [locale, dict] of Object.entries(dictionaries)) {
            try {
              disposers.push(ctx.locale.register(NS, locale, dict))
            } catch (err) {
              if (!/already has locale/.test(String(err?.message ?? err))) throw err
            }
          }
          return () => {
            for (const dispose of disposers.splice(0)) dispose()
          }
        }, 'dsh-session-title-regen: dictionaries')
        const t = ctx.locale.bind(NS)
        ctx.effect(() => ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register(
          { name: 'sidebar.workspaces.session.menu.item', id: 'session-title-regen', order: 500 },
          ({ sessionId, useMenuOpenState }) => {
            const [, setMenuOpen] = useMenuOpenState()
            return h('button', {
              type: 'button',
              role: 'menuitem',
              onClick() {
                setMenuOpen(false)
                try {
                  ctx.remote.commands.execute(sessionId, '/session-title-regen', [])
                    .then((exec) => {
                      if (exec?.result?.kind === 'error') {
                        console.error('[dsh-session-title-regen]', exec.result.text)
                      }
                    })
                    .catch((err) => console.error('[dsh-session-title-regen]', err))
                } catch (err) {
                  console.error('[dsh-session-title-regen]', err)
                }
              },
            }, t('regenerateTitle'))
          },
        )), 'dsh-session-title-regen: menu item')
        // Settings card: keyed by the bundle's package name (plugins.bundle.config on
        // DSH 0.1.7+ keys a bundle's own configuration by its package name). The summary
        // view renders nothing; the detail view renders the title-model selector.
        ctx.effect(() => ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: 'dsh-session-title-regen',
          locale: NS,
          inject: () => ({ t }),
        }, (ownerProps = {}) => ownerProps.view === 'summary' ? null : h(TitleModelCard, { t })),
        ), 'dsh-session-title-regen: settings card')
      },
    }
  },
})