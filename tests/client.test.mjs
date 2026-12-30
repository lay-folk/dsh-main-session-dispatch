import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const CLIENT_SOURCE = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')

function loadClient() {
  let definition = null
  const scheduled = []
  const window = {
    __MSP_TEST__: true,
    __ModuleLoader__: { load(def) { definition = def } },
  }
  const sandbox = {
    window,
    console,
    document: {
      body: {},
      querySelectorAll() { return [] },
      addEventListener() {},
      removeEventListener() {},
    },
    setTimeout(fn) { scheduled.push(fn); return scheduled.length },
    clearTimeout() {},
    setInterval() { return 1 },
    clearInterval() {},
  }
  vm.runInNewContext(CLIENT_SOURCE, sandbox, { filename: 'client/client.js' })
  assert.ok(definition, 'client module registered')
  const plugin = definition.factory(() => ({ createElement() { return {} } }))
  assert.ok(plugin.__test, 'test hooks exposed when window.__MSP_TEST__ is set')
  return { plugin, api: plugin.__test, state: plugin.__test.state, scheduled }
}

function makeCtx({ ws, rpc, contextMenus } = {}) {
  const cleanups = []
  const rpcCalls = []
  const connection = {
    rpc: {
      call(channel, endpoint, payload) {
        rpcCalls.push({ channel, endpoint, payload })
        if (rpc) return rpc(channel, endpoint, payload)
        return Promise.resolve({ ok: true, value: { removed: true } })
      },
    },
  }
  const ctx = {
    connection,
    uiWorkspace: ws,
    contextMenus,
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
      return () => {}
    },
  }
  return { ctx, rpcCalls, cleanups }
}

test('applyLinks filters malformed links and stores host blank list', () => {
  const { api, state } = loadClient()
  api.applyLinks({ c1: 'p1', c2: 'p1', bad: 'bad', self: 'self' }, ['c1', 'c2', 42])
  assert.deepEqual(Object.keys(state.links).sort(), ['c1', 'c2'])
  assert.deepEqual([...state.blank].sort(), ['c1', 'c2'])
  assert.equal(state.links.c1, 'p1')
  assert.equal(state.links.bad, undefined)
  assert.equal(state.links.self, undefined)
})

test('dissolve hides only blank linked children locally, calls unlink once, and retries pending', async () => {
  const rpcCalls = []
  const { ctx } = makeCtx({
    rpc(_channel, endpoint, payload) {
      rpcCalls.push(`${endpoint}:${payload.sessionId}`)
      return Promise.resolve({ ok: true, value: { removed: true } })
    },
  })
  const { api, state } = loadClient()
  api.applyLinks({ c1: 'p', c2: 'p', cReal: 'p' }, ['c1', 'c2'])

  assert.equal(api.dissolveBlankLinkedChildren(ctx), 2)
  assert.deepEqual(Object.keys(state.links), ['cReal'])
  assert.deepEqual([...state.detached].sort(), ['c1', 'c2'])
  assert.deepEqual(rpcCalls.sort(), ['unlink-child:c1', 'unlink-child:c2'])

  // 重复触发（例如 startSession guard 之后又冒泡到点击兜底）不重复发请求。
  assert.equal(api.dissolveBlankLinkedChildren(ctx), 0)
  assert.equal(rpcCalls.length, 2)

  api.retryDetachedUnlinks(ctx)
  assert.equal(rpcCalls.length, 4)
})

test('detached child stays hidden until host confirms; real child is never hidden', async () => {
  const { ctx } = makeCtx()
  const { api, state } = loadClient()
  api.applyLinks({ c1: 'p', cReal: 'p' }, ['c1'])
  assert.equal(api.dissolveBlankLinkedChildren(ctx), 1)

  // host 还没处理完 unlink：仍返回 c1 的链接和 blank 标记 -> 本地继续隐藏。
  api.applyLinks({ c1: 'p', cReal: 'p' }, ['c1'])
  assert.deepEqual(Object.keys(state.links), ['cReal'])
  assert.ok(state.detached.has('c1'))

  // host 确认移除：detached 清空，cReal 保留。
  api.applyLinks({ cReal: 'p' }, [])
  assert.deepEqual(Object.keys(state.links), ['cReal'])
  assert.equal(state.detached.size, 0)

  // 另一种情况：host 还没来得及移除，但用户已在 c1 里发消息（blank=false） -> 恢复显示为真实子级。
  const fresh = loadClient()
  fresh.api.applyLinks({ c1: 'p', cReal: 'p' }, ['c1'])
  fresh.api.dissolveBlankLinkedChildren(ctx)
  assert.ok(fresh.state.detached.has('c1'))
  fresh.api.applyLinks({ c1: 'p', cReal: 'p' }, ['cReal'])
  assert.deepEqual(Object.keys(fresh.state.links).sort(), ['c1', 'cReal'])
  assert.equal(fresh.state.detached.size, 0)
})

test('native startSession guard dissolves blank links before DSH picks a reusable blank session', () => {
  const events = []
  const original = function startSession(...args) {
    events.push(['start', ...args])
    return 'started'
  }
  const ws = { startSession: original, openSession() {} }
  const { ctx, rpcCalls, cleanups } = makeCtx({
    ws,
    rpc(_channel, endpoint, payload) {
      events.push([endpoint, payload.sessionId])
      return Promise.resolve({ ok: true, value: { removed: true } })
    },
  })
  const { api, state } = loadClient()
  api.applyLinks({ c1: 'p', c2: 'p', cReal: 'p' }, ['c1', 'c2'])
  api.installNativeNewSessionGuard(ctx)
  assert.notEqual(ws.startSession, original)

  const result = ws.startSession('ws-709', { foo: 1 })
  assert.equal(result, 'started')
  assert.deepEqual(events, [
    ['unlink-child', 'c1'],
    ['unlink-child', 'c2'],
    ['start', 'ws-709', { foo: 1 }],
  ])
  assert.deepEqual(rpcCalls.map((c) => c.payload.sessionId).sort(), ['c1', 'c2'])
  assert.deepEqual(Object.keys(state.links), ['cReal'])
  assert.deepEqual([...state.detached].sort(), ['c1', 'c2'])

  assert.equal(cleanups.length, 1)
  cleanups[0]()
  assert.equal(ws.startSession, original)
})

test('context menu marks the freshly spawned child blank before the next host refresh', async () => {
  let registered = null
  const opened = []
  const ws = { startSession() {}, openSession(id) { opened.push(id) } }
  const { ctx, rpcCalls } = makeCtx({
    ws,
    contextMenus: {
      register(config) { registered = config; return () => {} },
    },
    rpc(_channel, endpoint, payload) {
      if (endpoint === 'spawn-child') return Promise.resolve({ ok: true, value: { sessionId: 'new-child' } })
      return Promise.resolve({ ok: false })
    },
  })
  const { api, state } = loadClient()
  api.installContextMenu(ctx)
  assert.ok(registered)
  const items = registered.resolve({ sessionId: 'parent-1' })
  assert.equal(items.length, 1)
  assert.equal(items[0].label, '新开子会话')

  await items[0].run()
  assert.equal(state.links['new-child'], 'parent-1')
  assert.ok(state.blank.has('new-child'))
  assert.deepEqual(opened, ['new-child'])
  assert.equal(rpcCalls[0].endpoint, 'spawn-child')
  assert.equal(rpcCalls[0].payload.parentSessionId, 'parent-1')

  // 工作区“+”紧随其后触发：新子会话仍被识别为可解除的空白子会话。
  assert.equal(api.dissolveBlankLinkedChildren(ctx), 1)
  assert.equal(state.links['new-child'], undefined)
  assert.equal(rpcCalls[1].endpoint, 'unlink-child')
  assert.equal(rpcCalls[1].payload.sessionId, 'new-child')
})
