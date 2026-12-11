/**
 * Client half of dsh-session-title-regen.
 *
 * Adds a "Regenerate session title" row to every session's right-click menu
 * (sidebar.workspaces.session.menu.item, rendered before the built-in
 * Archive action) and executes the host /session-title-regen command for that
 * session. Feedback is silent: the refreshed sidebar title is the signal;
 * failures are logged to the console only.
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
        ctx.locale.register(NS, 'zh', { regenerateTitle: '重新生成会话标题' })
        ctx.locale.register(NS, 'en', { regenerateTitle: 'Regenerate session title' })
        const t = ctx.locale.bind(NS)
        ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register(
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
        ))
      },
    }
  },
})
