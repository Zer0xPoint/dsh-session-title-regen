/**
 * Client half of dsh-session-title-regen.
 *
 * Adds a "Regenerate session title" row to every session's right-click menu
 * (sidebar.workspaces.session.menu.item, rendered before the built-in
 * Archive action) and executes the host /session-title-regen command for that
 * session. Feedback is silent: the refreshed sidebar title is the signal;
 * failures are logged to the console only.
 *
 * Registrations are fiber-lifecycle bound (required since DSH 0.3.0-rc.1):
 * the client module system tears the fiber down and re-imports this module on
 * every profile recomposition that changes the module revision (DSH upgrade,
 * file change in a linked package). Service state outlives the fiber, and
 * locale.register throws on a duplicate (ns, locale) occupant, so the
 * dictionaries and the slot injection are tied to the fiber with ctx.effect:
 * disposal removes them, re-activation re-registers cleanly. Dictionaries
 * additionally tolerate a stale occupant left by a pre-fix cycle (identical
 * content kept in place), so the plugin self-heals without a page reload.
 */
window.__ModuleLoader__.load({
  id: 'dsh-session-title-regen',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'sessionTitleRegen'
    return {
      inject: ['slots', 'locale', 'remote', 'remote.commands'],
      apply(ctx) {
        // Fiber-lifecycle-bound registration. The dictionaries tolerate a
        // stale occupant left by a pre-fix activation cycle (fiber disposed,
        // registration survived without a disposer): the content is ours and
        // identical, so keep it instead of failing the whole activation.
        const dictionaries = {
          zh: { regenerateTitle: '重新生成会话标题' },
          en: { regenerateTitle: 'Regenerate session title' },
        }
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
      },
    }
  },
})