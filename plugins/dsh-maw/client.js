window.__ModuleLoader__.load({
  id: '@local/maw-edit-queue',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    return {
      inject: ['slots', 'locale', 'remote'],
      apply(ctx) {
        const text = (zh, en) => ctx.locale.resolveText({ zh, en })
        function Board({ sessionId }) {
          const [state, set] = React.useState(null)
          const request = React.useRef(0)
          React.useEffect(() => () => { request.current++ }, [sessionId])
          if (!sessionId) return null
          const shown = state?.id === sessionId
          async function refresh() {
            const token = ++request.current
            set({ id: sessionId, loading: true })
            try {
              const reply = await ctx.remote.commands.execute(sessionId, '/maw status', [])
              if (!reply.ok) throw new Error(reply.error.message)
              const result = reply.value?.result
              if (!result || result.kind !== 'success') throw new Error(result?.text || text('查询失败', 'Query failed'))
              if (token === request.current) set({ id: sessionId, body: result.text })
            } catch (err) {
              if (token === request.current) set({ id: sessionId, body: err.message, error: true })
            }
          }
          const button = { color: 'inherit', font: 'inherit', padding: '2px 6px', cursor: 'pointer', background: 'transparent', border: '1px solid currentColor', borderRadius: 6 }
          const close = () => { request.current++; set(null) }
          return h('div', { style: { position: 'relative' }, onKeyDown: e => { if (e.key === 'Escape') close() } },
            h('button', { type: 'button', style: button, 'aria-expanded': shown, title: text('查看项目任务与租约', 'Project tasks and leases'), onClick: shown ? close : refresh }, 'MAW'),
            shown && h('section', { style: { position: 'absolute', insetInlineEnd: 0, bottom: 'calc(100% + 6px)', width: 'min(340px, 75vw)', background: 'var(--dsw-alias-bg-base, Canvas)', color: 'var(--dsw-alias-text-primary, CanvasText)', border: '1px solid currentColor', borderRadius: 10, padding: 12, zIndex: 10 } },
              h('strong', null, text('项目协调', 'Project coordination')),
              h('pre', { role: state.error ? 'alert' : 'status', style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: '36vh', overflow: 'auto', fontSize: 12 } }, state.loading ? text('查询中…', 'Loading…') : state.body),
              h('button', { type: 'button', style: button, disabled: state.loading, onClick: refresh }, text('刷新', 'Refresh')), ' ',
              h('button', { type: 'button', style: button, onClick: close }, text('关闭', 'Close'))))
        }
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock', id: 'maw-board', order: 5,
        }, Board))
      },
    }
  },
})
