/**
 * Host half of dsh-session-title-regen.
 *
 * Registers the /session-title-regen session command: it re-runs the session
 * title provider for the receiving session, which unpins a manually-set
 * (source: user) title and resumes automatic titling. The client half calls
 * it through ctx.remote.commands.execute from the session-row context menu.
 */

/** The commands service must be mounted before we register. */
export const inject = ['commands']

/**
 * @param ctx - plugin context; `sessionTitle` is optional (mounted by the
 * session-title provider bundle), so it is resolved lazily with ctx.get.
 */
export function apply(ctx) {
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
