import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { apply } from '../index.js'

function createHost({ sessions = [], links, failList = false } = {}) {
  const stateDir = mkdtempSync(path.join(tmpdir(), 'msp-host-'))
  if (links !== undefined) {
    writeFileSync(path.join(stateDir, 'links.json'), JSON.stringify({ version: 1, updatedAt: '1970-01-01T00:00:00.000Z', links }), 'utf8')
  }
  const store = new Map(sessions.map((s) => [s.sessionId, { ...s }]))
  let seq = 0
  const createdLocations = []
  const warnings = []
  const controller = {
    async state({ sessionId }) {
      if (!store.has(sessionId)) throw new Error(`unknown session ${sessionId}`)
      return { sessionId }
    },
    async list() {
      if (failList) throw new Error('list failed')
      return { items: [...store.values()].map((s) => ({ ...s })) }
    },
    async create(location) {
      const sessionId = `session-new-${++seq}`
      store.set(sessionId, { sessionId, blank: true, ...location })
      createdLocations.push(location)
      return { sessionId }
    },
  }
  let route = null
  const disposers = []
  const ctx = {
    logger: { warn: (m) => warnings.push(String(m)), info() {} },
    sessionController: controller,
    workspaceRegistry: { async resolveBySession() { return { id: 'ws-709' } } },
    webServer: { register(r) { route = r; return () => { route = null } } },
    connection: {},
    tools: { register() { return () => {} } },
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose) },
  }
  apply(ctx, { stateDir })
  assert.ok(route, 'links route registered')

  async function request({ method = 'GET', url = '/dsh-main-session-dispatch/links', headers = {}, body } = {}) {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(body, 'utf8')])
    req.method = method
    req.url = url
    req.headers = { host: '127.0.0.1:25192', ...headers }
    let status = 0
    let responseBody = ''
    const res = {
      writeHead(code) { status = code; return res },
      end(chunk) { if (chunk !== undefined) responseBody += String(chunk) },
    }
    await route.handler(req, res)
    return { status, body: responseBody }
  }

  async function getLinks() {
    const res = await request()
    assert.equal(res.status, 200)
    return JSON.parse(res.body)
  }

  async function rpc(method, payload = {}, rawPayload) {
    const body = JSON.stringify({ rpcId: 'test-rpc', method, payload: rawPayload !== undefined ? rawPayload : payload })
    const res = await request({ method: 'POST', headers: { 'content-type': 'application/json' }, body })
    assert.equal(res.status, 200)
    const parsed = JSON.parse(res.body)
    assert.equal(parsed.type, 'server-response')
    return parsed.result
  }

  function linkFile() {
    return JSON.parse(readFileSync(path.join(stateDir, 'links.json'), 'utf8'))
  }

  function dispose() {
    while (disposers.length) {
      try { disposers.pop()() } catch { /* ignore */ }
    }
    rmSync(stateDir, { recursive: true, force: true })
  }

  return { getLinks, rpc, request, controller, store, createdLocations, warnings, linkFile, dispose, stateDir }
}

test('empty state returns empty links and rejects non-loopback requests', async () => {
  const host = createHost()
  try {
    assert.deepEqual(await host.getLinks(), { links: {}, blank: [] })
    const rejected = await host.request({ headers: { host: 'evil.example' } })
    assert.equal(rejected.status, 403)
  } finally { host.dispose() }
})

test('spawn-child links a new blank child; native new-session reuse unlinks it and persists', async () => {
  const host = createHost({ sessions: [{ sessionId: 'parent-1', blank: false, cwd: 'E:/709' }] })
  try {
    await host.getLinks()
    const spawned = await host.rpc('spawn-child', { parentSessionId: 'parent-1' })
    assert.equal(spawned.ok, true)
    const childId = spawned.value.sessionId
    assert.deepEqual(host.createdLocations, [{ workspaceId: 'ws-709' }])
    assert.deepEqual(await host.getLinks(), { links: { [childId]: 'parent-1' }, blank: [childId] })
    assert.deepEqual(host.linkFile().links, { [childId]: 'parent-1' })

    // 用户点击原生“新会话/工作区 +”：客户端会先调用 unlink-child。
    const unlinked = await host.rpc('unlink-child', { sessionId: childId })
    assert.equal(unlinked.ok, true)
    assert.deepEqual(unlinked.value, { sessionId: childId, removed: true, reason: 'removed' })
    assert.deepEqual(await host.getLinks(), { links: {}, blank: [] })
    assert.deepEqual(host.linkFile().links, {})

    assert.deepEqual((await host.rpc('unlink-child', { sessionId: childId })).value, {
      sessionId: childId, removed: false, reason: 'not-linked',
    })
  } finally { host.dispose() }
})

test('a child with messages is a real child and is never unlinked', async () => {
  const host = createHost({ sessions: [{ sessionId: 'parent-1', blank: false, cwd: 'E:/709' }] })
  try {
    const spawned = await host.rpc('spawn-child', { parentSessionId: 'parent-1' })
    const childId = spawned.value.sessionId
    host.store.get(childId).blank = false // 用户已在子会话里发出首条消息
    const unlinked = await host.rpc('unlink-child', { sessionId: childId })
    assert.deepEqual(unlinked.value, { sessionId: childId, removed: false, reason: 'not-blank' })
    assert.deepEqual(await host.getLinks(), { links: { [childId]: 'parent-1' }, blank: [] })
    assert.deepEqual(host.linkFile().links, { [childId]: 'parent-1' })
  } finally { host.dispose() }
})

test('startup cleanup removes only stale saved blank links and keeps fresh runtime spawns', async () => {
  const host = createHost({
    sessions: [
      { sessionId: 'p-keep', blank: false },
      { sessionId: 'c-stale', blank: true, cwd: 'E:/709' },
      { sessionId: 'c-real', blank: false, cwd: 'E:/709' },
    ],
    links: { 'c-stale': 'p-keep', 'c-real': 'p-keep', 'c-gone': 'p-keep' },
  })
  try {
    const first = await host.getLinks()
    assert.deepEqual(first, { links: { 'c-real': 'p-keep', 'c-gone': 'p-keep' }, blank: [] })
    assert.deepEqual(host.linkFile().links, { 'c-real': 'p-keep', 'c-gone': 'p-keep' })
    assert.ok(host.warnings.some((w) => w.includes('removed 1 stale blank child link')))

    // 本次进程启动后新开的空白子会话不受启动清理影响，仍显示为子级。
    const spawned = await host.rpc('spawn-child', { parentSessionId: 'p-keep' })
    const childId = spawned.value.sessionId
    assert.deepEqual(await host.getLinks(), {
      links: { 'c-real': 'p-keep', 'c-gone': 'p-keep', [childId]: 'p-keep' },
      blank: [childId],
    })
  } finally { host.dispose() }
})

test('unlink is rejected when session listing fails; bad payloads are handled', async () => {
  const host = createHost({ sessions: [{ sessionId: 'parent-1', blank: false, cwd: 'E:/709' }] })
  try {
    const spawned = await host.rpc('spawn-child', { parentSessionId: 'parent-1' })
    const childId = spawned.value.sessionId
    await host.getLinks()
    host.controller.list = async () => { throw new Error('list failed') }
    assert.deepEqual((await host.rpc('unlink-child', { sessionId: childId })).value, {
      sessionId: childId, removed: false, reason: 'list-failed',
    })
    assert.deepEqual(await host.getLinks(), { links: { [childId]: 'parent-1' }, blank: null })
    const missing = await host.rpc('unlink-child', {})
    assert.equal(missing.ok, false)
    assert.equal(missing.error.code, 'unlink-child-failed')
    assert.equal((await host.rpc('unlink-child', { sessionId: '   ' })).ok, false)
  } finally { host.dispose() }
})
