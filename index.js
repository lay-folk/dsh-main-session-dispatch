/**
 * dsh-main-session-dispatch
 *
 * Lets a DSH main agent create ordinary, top-level DSH sessions ("main sessions",
 * the same kind as clicking 新会话) and coordinate them:
 *   - main_session_spawn  : create + prompt one or more independent main sessions
 *   - main_session_send   : send a follow-up instruction to one of them
 *   - main_session_wait   : wait for completion (optional; background callbacks arrive on their own)
 *   - main_session_cancel : cancel the active turn of a session
 *   - main_session_list   : list sessions tracked by this plugin
 *
 * Uses only Node built-ins and the DSH host services sessionController/tools/workspaceRegistry.
 * No @deepseek-ai/* imports: external plugins cannot resolve them reliably.
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const name = 'main-session-dispatch'
export const inject = ['tools', 'sessionController', 'workspaceRegistry', 'webServer', 'connection']

const DEFAULT_MAX_TASKS = 16
const DEFAULT_WAIT_MS = 300_000
const MAX_WAIT_MS = 600_000
const WATCH_SLICE_MS = 60_000
const MAX_NOTIFY_CHARS = 12_000
const MAX_RESULT_CHARS = 30_000
const LINKS_PREFIX = '/dsh-main-session-dispatch'
const LINKS_PATH = `${LINKS_PREFIX}/links`
const LINKS_ENDPOINT = 'links'
const SPAWN_CHILD_PATH = `${LINKS_PREFIX}/spawn-child`
const SPAWN_CHILD_ENDPOINT = 'spawn-child'
const UNLINK_CHILD_ENDPOINT = 'unlink-child'

const STATUS_LABELS = {
  starting: '启动中',
  running: '运行中',
  completed: '已完成',
  needs_input: '需要输入/待处理',
  cancelled: '已取消',
  failed: '执行失败',
}

function clampInt(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

function truncate(text, max) {
  const s = typeof text === 'string' ? text : String(text ?? '')
  if (s.length <= max) return s
  return `${s.slice(0, max)}\n…（内容过长已截断 ${s.length - max} 字符）`
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('aborted'))
      return
    }
    const timer = setTimeout(() => {
      cleanup()
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      cleanup()
      reject(signal.reason ?? new Error('aborted'))
    }
    const cleanup = () => signal?.removeEventListener?.('abort', onAbort)
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

/** 旧版兜底：仅 loopback Host + 同源（与 dsh-zentao-panel 的信任栅栏一致）。 */
function isTrustedLoopbackRequest(req) {
  const host = req.headers?.host
  if (!host) return false
  const hostName = host.split(':')[0]
  if (!['127.0.0.1', 'localhost', '::1'].includes(hostName)) return false
  if (req.headers['sec-fetch-site'] === 'cross-site') return false
  const origin = req.headers.origin
  if (origin === undefined) return true
  try { return new URL(origin).host === host } catch { return false }
}

/** Extract the newest assistant text message from wait().output.records. */
function extractAssistantText(records) {
  if (!Array.isArray(records)) return ''
  const sorted = [...records].sort((a, b) => {
    const sa = a?.event?.seq ?? a?.seq ?? -1
    const sb = b?.event?.seq ?? b?.seq ?? -1
    return sb - sa
  })
  for (const record of sorted) {
    const event = record?.event ?? record
    if (!event || event.type !== 'assistant/message') continue
    const content = event.data?.message?.content
    if (!Array.isArray(content)) continue
    const text = content
      .filter((part) => part?.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('\n')
      .trim()
    if (text !== '') return text
  }
  return ''
}

export function apply(ctx, config = {}) {
  const logger = typeof ctx.logger === 'function' ? ctx.logger(name) : (ctx.logger ?? console)
  const warn = (message) => {
    try {
      const fn = logger?.warn ?? logger?.info ?? console.warn
      fn.call(logger, message)
    } catch {
      /* logging must never break dispatch */
    }
  }

  const controller = ctx.sessionController
  const maxTasks = clampInt(config.maxTasks, DEFAULT_MAX_TASKS, 1, 32)
  /** @type {Map<string, any>} */
  const tracked = new Map()
  let disposed = false

  // 侧栏树需要知道“哪个主会话由哪个主会话派发”。这份关系跨重启保留，
  // 通过 loopback GET 路由交给客户端插件读取；不写进会话内容。
  const stateDir = typeof config.stateDir === 'string' && config.stateDir.trim() !== ''
    ? config.stateDir
    : path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'storages', 'main-session-dispatch')
  const linksFile = path.join(stateDir, 'links.json')
  /** @type {Record<string, string>} */
  const parentLinks = {}
  try {
    const saved = JSON.parse(readFileSync(linksFile, 'utf8'))
    if (saved && typeof saved.links === 'object' && saved.links !== null) {
      for (const [childId, parentId] of Object.entries(saved.links)) {
        if (typeof childId === 'string' && typeof parentId === 'string' && childId !== parentId) parentLinks[childId] = parentId
      }
    }
  } catch { /* 首次运行还没有 links.json */ }
  const savedAtLoad = Object.keys(parentLinks)
  let startupCleanupPromise = null

  function isAncestorOf(ancestorId, sessionId) {
    let cur = sessionId
    const seen = new Set()
    while (typeof cur === 'string' && cur && !seen.has(cur)) {
      if (cur === ancestorId) return true
      seen.add(cur)
      cur = parentLinks[cur]
    }
    return false
  }

  function saveParentLinks() {
    try {
      mkdirSync(stateDir, { recursive: true })
      writeFileSync(linksFile, JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), links: parentLinks }, null, 2), 'utf8')
    } catch (error) {
      warn(`${name}: could not persist parent links: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  function rememberParent(childId, parentId) {
    if (typeof childId !== 'string' || typeof parentId !== 'string' || childId === parentId) return
    if (parentLinks[childId] === parentId) return
    // 不让已有归属的会话被改挂到别处，也防止向上回报/误发消息把边挂反成环。
    if (parentLinks[childId] !== undefined) return
    if (isAncestorOf(childId, parentId)) return
    parentLinks[childId] = parentId
    saveParentLinks()
  }

  async function listLinkedBlankSessions() {
    if (Object.keys(parentLinks).length === 0) return []
    try {
      const listed = await controller.list({}, AbortSignal.timeout(10_000))
      const items = Array.isArray(listed?.items) ? listed.items : []
      const blank = new Set()
      for (const item of items) {
        if (item && typeof item.sessionId === 'string' && item.blank === true) blank.add(item.sessionId)
      }
      return Object.keys(parentLinks).filter((id) => blank.has(id))
    } catch (error) {
      warn(`${name}: sessionController.list failed: ${error instanceof Error ? error.message : String(error)}`)
      return null
    }
  }

  /**
   * DSH 原生“新会话/工作区 +”会复用工作区里第一个空白会话（navigation.ts createInWorkspace）。
   * “新开子会话”刚创建时也是空白会话；如果用户没在其中发首条消息、而是点了原生“新会话”，
   * 这个空白会话就会被 DSH 当成新主会话复用。解除它尚未开始对话的临时父子关系。
   */
  async function unlinkBlankChild(childId) {
    if (typeof childId !== 'string' || childId === '') return { removed: false, reason: 'invalid-session' }
    if (parentLinks[childId] === undefined) return { removed: false, reason: 'not-linked' }
    let listed
    try {
      listed = await controller.list({}, AbortSignal.timeout(10_000))
    } catch (error) {
      warn(`${name}: sessionController.list failed: ${error instanceof Error ? error.message : String(error)}`)
      return { removed: false, reason: 'list-failed' }
    }
    const items = Array.isArray(listed?.items) ? listed.items : []
    const item = items.find((entry) => entry?.sessionId === childId)
    if (!item) return { removed: false, reason: 'not-found' }
    if (item.blank !== true) return { removed: false, reason: 'not-blank' }
    delete parentLinks[childId]
    saveParentLinks()
    return { removed: true, reason: 'removed' }
  }

  // 插件重启前遗留的空白会话链接一定是已放弃的临时关系（本进程尚未执行过 spawn-child）。
  // 在首次读取 links 前清掉，这样升级后旧的异常缩进不会继续显示。
  function cleanupStaleBlankLinks() {
    if (startupCleanupPromise) return startupCleanupPromise
    startupCleanupPromise = (async () => {
      if (savedAtLoad.length === 0) return
      let listed
      try {
        listed = await controller.list({}, AbortSignal.timeout(10_000))
      } catch (error) {
        warn(`${name}: startup sessionController.list failed: ${error instanceof Error ? error.message : String(error)}`)
        return
      }
      const items = Array.isArray(listed?.items) ? listed.items : []
      const blank = new Set()
      for (const item of items) {
        if (item && typeof item.sessionId === 'string' && item.blank === true) blank.add(item.sessionId)
      }
      let changed = false
      for (const id of savedAtLoad) {
        if (parentLinks[id] !== undefined && blank.has(id)) {
          delete parentLinks[id]
          changed = true
        }
      }
      if (changed) {
        saveParentLinks()
        warn(`${name}: removed ${savedAtLoad.filter((id) => blank.has(id)).length} stale blank child link(s) on startup`)
      }
    })()
    return startupCleanupPromise
  }

  function mountLinksRoute() {
    const webServer = ctx.webServer
    if (!webServer || typeof webServer.register !== 'function') return () => {}
    const route = {
      kind: 'prefix',
      path: LINKS_PREFIX,
      handler: async (req, res) => {
        const connection = ctx.connection
        let rejection
        if (typeof connection?.requestRejection === 'function') {
          try { rejection = connection.requestRejection(req) } catch { rejection = 403 }
        } else if (!isTrustedLoopbackRequest(req)) {
          rejection = 403
        }
        if (rejection !== undefined) {
          res.writeHead(rejection, { 'content-type': 'text/plain; charset=utf-8' })
          res.end(rejection === 401 ? 'unauthorized' : 'forbidden')
          return
        }
        const url = new URL(req.url ?? '/', 'http://localhost')
        if (req.method === 'GET' && url.pathname === LINKS_PATH) {
          await cleanupStaleBlankLinks()
          const blank = await listLinkedBlankSessions()
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify({ links: parentLinks, blank }))
          return
        }
        if (req.method === 'POST' && (url.pathname === LINKS_PATH || url.pathname === SPAWN_CHILD_PATH)) {
          const mediaType = String(req.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase()
          if (mediaType !== 'application/json') {
            res.writeHead(415, { 'content-type': 'text/plain; charset=utf-8' })
            res.end('content type must be application/json')
            return
          }
          const chunks = []
          let size = 0
          for await (const chunk of req) {
            size += chunk.length
            if (size > 65536) {
              res.writeHead(413, { 'content-type': 'text/plain; charset=utf-8' })
              res.end('body too large')
              return
            }
            chunks.push(chunk)
          }
          let body
          try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch {
            res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
            res.end('body is not JSON')
            return
          }
          const rpcId = body && typeof body.rpcId === 'string' ? body.rpcId : 'invalid-request'
          const method = body && typeof body.method === 'string' ? body.method : null
          let result
          if (method === LINKS_ENDPOINT) {
            await cleanupStaleBlankLinks()
            result = { ok: true, value: { links: parentLinks, blank: await listLinkedBlankSessions() } }
          } else if (method === SPAWN_CHILD_ENDPOINT) {
            try {
              const parentSessionId = body?.payload?.parentSessionId
              if (typeof parentSessionId !== 'string' || parentSessionId.trim() === '') {
                throw new Error('缺少父会话 ID')
              }
              const child = await createLinkedChild(parentSessionId.trim())
              result = { ok: true, value: child }
            } catch (error) {
              result = {
                ok: false,
                error: {
                  code: 'spawn-child-failed',
                  message: error instanceof Error ? error.message : String(error),
                  details: {},
                },
              }
            }
          } else if (method === UNLINK_CHILD_ENDPOINT) {
            try {
              const sessionId = body?.payload?.sessionId
              if (typeof sessionId !== 'string' || sessionId.trim() === '') {
                throw new Error('缺少会话 ID')
              }
              const childId = sessionId.trim()
              const outcome = await unlinkBlankChild(childId)
              result = { ok: true, value: { sessionId: childId, ...outcome } }
            } catch (error) {
              result = {
                ok: false,
                error: {
                  code: 'unlink-child-failed',
                  message: error instanceof Error ? error.message : String(error),
                  details: {},
                },
              }
            }
          } else {
            result = { ok: false, error: { code: 'bad-request', message: `Unknown endpoint: ${String(method)}`, details: {} } }
          }
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify({ type: 'server-response', rpcId, result }))
          return
        }
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('not found')
      },
    }
    const registered = webServer.register(route)
    if (typeof registered === 'function') return () => { try { registered() } catch { /* 已清理 */ } }
    if (registered && typeof registered.then === 'function') {
      let done = false
      return async () => {
        if (done) return
        done = true
        try { const dispose = await registered; if (typeof dispose === 'function') dispose() } catch { /* 已清理 */ }
      }
    }
    return () => {}
  }

  function makeRecord({ sessionId, title, parent, startSeq }) {
    rememberParent(sessionId, parent?.id)
    return {
      sessionId,
      title: title || sessionId,
      parent,
      parentSessionId: parent?.id ?? null,
      createdAt: Date.now(),
      doneAt: null,
      status: 'starting',
      reason: null,
      error: null,
      finalText: '',
      startSeq,
      controller: null,
      runId: null,
      cancelled: false,
      waiters: new Set(),
      done: null,
      resolveDone: null,
    }
  }

  function resetRun(record, startSeq) {
    if (record.controller) {
      try { record.controller.abort() } catch { /* already aborted */ }
    }
    const ac = new AbortController()
    const lifetime = record.parent?.lifetimeSignal
    if (lifetime && typeof lifetime.addEventListener === 'function') {
      if (lifetime.aborted) ac.abort(lifetime.reason)
      else lifetime.addEventListener('abort', () => ac.abort(lifetime.reason), { once: true })
    }
    const runId = Symbol('main-session-run')
    record.controller = ac
    record.runId = runId
    record.startSeq = startSeq
    record.status = 'running'
    record.reason = null
    record.error = null
    record.finalText = ''
    record.doneAt = null
    record.cancelled = false
    record.done = new Promise((resolve) => { record.resolveDone = resolve })
    return { ac, runId }
  }

  function deliverToParent(record) {
    if (disposed) return
    const parent = record.parent
    if (!parent) return
    if (parent.lifetimeSignal?.aborted) return
    const label = STATUS_LABELS[record.status] ?? record.status
    const lines = [
      '[主会话回报]',
      `会话：${record.title}`,
      `session_id：${record.sessionId}`,
      `状态：${label}${record.reason ? ` (${record.reason})` : ''}`,
    ]
    if (record.error) lines.push(`错误：${record.error}`)
    if (record.finalText) {
      lines.push('最终回复：', truncate(record.finalText, MAX_NOTIFY_CHARS))
    } else {
      lines.push('最终回复：（没有可展示的助手文本输出）')
    }
    if (record.status === 'needs_input') {
      lines.push('', '子会话正在等待输入/处理；可用 main_session_send 回复或让用户处理。')
    } else if (record.status === 'running') {
      lines.push('')
    } else {
      lines.push('', '如需继续该会话，用 main_session_send 指定 session_id 下达后续指令；多条并行任务可用 main_session_wait 统一等待。不要轮询。')
    }
    const message = {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: lines.join('\n') }],
      source: {
        kind: 'main-session-dispatch',
        form: 'notice',
        sessionId: record.sessionId,
        status: record.status,
      },
    }
    try {
      const statusNow = typeof parent.status === 'string' ? parent.status : 'running'
      if (statusNow === 'running' && typeof parent.steer === 'function') {
        parent.steer(message)
        return
      }
      if (typeof parent.followup === 'function') {
        parent.followup(message)
        return
      }
      if (typeof parent.inject === 'function') {
        parent.inject(message)
        return
      }
      warn(`${name}: child ${record.sessionId} finished, but parent Agent exposes no steer/followup/inject`)
    } catch (error) {
      warn(`${name}: could not deliver report for ${record.sessionId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  function finalizeRecord(record, runId, result) {
    if (record.runId !== runId || record.status !== 'running') return
    record.status = result.status
    record.reason = result.reason ?? null
    record.error = result.error ?? null
    record.finalText = result.text ?? ''
    record.doneAt = Date.now()
    const waiters = [...record.waiters]
    record.waiters.clear()
    try { record.resolveDone?.(record) } catch { /* ignore */ }
    if (waiters.length > 0) {
      for (const wake of waiters) {
        try { wake() } catch { /* ignore */ }
      }
      return
    }
    deliverToParent(record)
  }

  function armWatcher(record, run) {
    const { ac, runId } = run
    ;(async () => {
      try {
        // Let prompt admission flip the Agent to running before the first wait().
        await sleep(180, ac.signal)
        for (;;) {
          if (ac.signal.aborted || record.runId !== runId) return
          const waited = await controller.wait({
            sessionId: record.sessionId,
            afterSeq: record.startSeq,
            timeoutMs: WATCH_SLICE_MS,
            maxMessages: 50,
          }, ac.signal)
          if (ac.signal.aborted || record.runId !== runId) return
          if (waited.reason === 'idle' || waited.reason === 'input-required') {
            const text = extractAssistantText(waited.output?.records)
            if (waited.reason === 'idle' && text === '' && !record.cancelled && (waited.state?.cursor ?? -1) <= record.startSeq) {
              // Guard against a transient "idle" observed before the prompt actually starts.
              await sleep(300, ac.signal)
              if (ac.signal.aborted || record.runId !== runId) return
              let liveState = null
              try {
                liveState = await controller.state({ sessionId: record.sessionId }, ac.signal)
              } catch { /* fall through */ }
              if (liveState?.running || (liveState?.pendingInput?.length ?? 0) > 0) continue
              if ((liveState?.cursor ?? -1) <= record.startSeq) {
                await sleep(1_000, ac.signal)
                if (ac.signal.aborted || record.runId !== runId) return
                try {
                  liveState = await controller.state({ sessionId: record.sessionId }, ac.signal)
                } catch { /* fall through */ }
                if (liveState?.running || (liveState?.pendingInput?.length ?? 0) > 0) continue
              }
            }
            const status = record.cancelled
              ? 'cancelled'
              : waited.reason === 'input-required' ? 'needs_input' : 'completed'
            finalizeRecord(record, runId, {
              status,
              reason: waited.reason,
              text,
              cursor: waited.state?.cursor ?? null,
            })
            return
          }
          // reason === 'timeout': keep watching in slices
        }
      } catch (error) {
        if (ac.signal.aborted || record.runId !== runId) return
        finalizeRecord(record, runId, {
          status: 'failed',
          error: error instanceof Error ? error.message : String(error),
        })
      }
    })()
  }

  function summarizeRecord(record, includeText = false) {
    const out = {
      sessionId: record.sessionId,
      title: record.title,
      status: record.status,
      parentSessionId: record.parentSessionId,
      createdAt: record.createdAt,
      doneAt: record.doneAt,
      reason: record.reason,
      error: record.error,
    }
    if (includeText) out.finalText = truncate(record.finalText ?? '', MAX_RESULT_CHARS)
    return out
  }

  function waitForRecord(record, timeoutMs) {
    if (record.status !== 'running') return Promise.resolve(record)
    return new Promise((resolve) => {
      let timer
      const wake = () => {
        clearTimeout(timer)
        record.waiters.delete(wake)
        resolve(record)
      }
      timer = setTimeout(() => {
        record.waiters.delete(wake)
        resolve(null)
      }, Math.max(1, timeoutMs))
      record.waiters.add(wake)
      if (record.status !== 'running') wake()
    })
  }

  async function getParentCwd(parent) {
    const direct = parent?.session?.header?.cwd
    if (typeof direct === 'string' && direct !== '') return direct
    try {
      const wd = ctx.get?.('workingDirectory')
      const value = wd?.get?.(parent?.session)
      if (typeof value === 'string' && value !== '') return value
    } catch { /* optional service */ }
    return undefined
  }

  async function resolveLocation(parent) {
    try {
      const ws = await ctx.workspaceRegistry?.resolveBySession?.(parent.id)
      if (ws?.id) return { workspaceId: ws.id }
    } catch (error) {
      warn(`${name}: workspaceRegistry.resolveBySession failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    const cwd = await getParentCwd(parent)
    return cwd ? { cwd } : {}
  }

  async function createLinkedChild(parentSessionId) {
    if (typeof parentSessionId !== 'string' || parentSessionId === '') throw new Error('缺少父会话 ID')
    // sessionController.state/list are Remote methods that require an AbortSignal;
    // calling them without one fails inside the generated remote wrapper.
    const lookupSignal = AbortSignal.timeout(30_000)
    try {
      await controller.state({ sessionId: parentSessionId }, lookupSignal)
    } catch (error) {
      throw new Error(`找不到父会话 ${parentSessionId}: ${error instanceof Error ? error.message : String(error)}`)
    }
    let location = {}
    try {
      const ws = await ctx.workspaceRegistry?.resolveBySession?.(parentSessionId)
      if (ws?.id) location = { workspaceId: ws.id }
    } catch (error) {
      warn(`${name}: workspaceRegistry.resolveBySession failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (!location.workspaceId) {
      try {
        const listed = await controller.list({}, lookupSignal)
        const items = Array.isArray(listed?.items) ? listed.items : []
        const parent = items.find((item) => item?.sessionId === parentSessionId)
        if (typeof parent?.cwd === 'string' && parent.cwd !== '') location = { cwd: parent.cwd }
      } catch (error) {
        warn(`${name}: sessionController.list failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (!location.workspaceId && !location.cwd) throw new Error('无法确定父会话所在工作区')
    const created = await controller.create(location)
    const sessionId = created?.sessionId
    if (typeof sessionId !== 'string' || sessionId === '') throw new Error('sessionController.create 未返回 sessionId')
    rememberParent(sessionId, parentSessionId)
    return { sessionId, parentSessionId }
  }

  async function ensureTracked(sessionId, parent, signal) {
    let record = tracked.get(sessionId)
    if (record) return record
    const state = await controller.state({ sessionId }, signal)
    record = makeRecord({
      sessionId,
      title: sessionId,
      parent,
      startSeq: -1,
    })
    tracked.set(sessionId, record)
    const run = resetRun(record, -1)
    armWatcher(record, run)
    return record
  }

  const spawnDefinition = {
    name: 'main_session_spawn',
    description:
      'Create one or more ordinary top-level DSH main sessions (独立主会话窗口, not subagents) in this workspace, give each its own task prompt, and let them run in parallel.'
      + ' Each child is an independent sidebar session with full DSH tools; it does NOT inherit this conversation, so the prompt must be fully self-contained (goal, paths, constraints, acceptance criteria and what to report).'
      + ' By default this returns immediately with session ids; when a child finishes or needs input, its final reply is pushed back into this conversation automatically as a [主会话回报] message.'
      + ' Use main_session_send for follow-ups, main_session_wait to optionally wait for results, main_session_cancel to stop a turn, and main_session_list to list tracked sessions.'
      + ' Great for several independent parallel workstreams; do not use it for work that needs this conversation\'s hidden context or for tiny single-step actions.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['tasks'],
      properties: {
        tasks: {
          type: 'array',
          minItems: 1,
          maxItems: 16,
          description: 'Independent tasks; each becomes its own main session. Prompts must be self-contained.',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['prompt'],
            properties: {
              title: {
                type: 'string',
                description: 'Optional short sidebar title for the new session.',
              },
              prompt: {
                type: 'string',
                description: 'Complete self-contained task prompt for this child main session.',
              },
              agentPreset: {
                type: 'string',
                description: 'Optional agent preset id to use for the new session. Omit to use the workspace default.',
              },
            },
          },
        },
        wait: {
          type: 'boolean',
          default: false,
          description: 'If true, block until all children finish (or timeoutMs elapses) and return their final texts in this tool result. Default false returns immediately and delivers reports asynchronously.',
        },
        timeoutMs: {
          type: 'integer',
          minimum: 1000,
          maximum: 600000,
          default: 300000,
          description: 'Only used when wait=true.',
        },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        if (value?.wait === true) {
          const sessions = Array.isArray(value.sessions) ? value.sessions : []
          const blocks = sessions.map((s) => renderSessionBlock(s))
          return [{ type: 'text', text: blocks.join('\n\n') || '没有创建任何主会话。' }]
        }
        const tasks = Array.isArray(value?.tasks) ? value.tasks : []
        const ok = tasks.filter((t) => t.sessionId)
        const failed = tasks.filter((t) => t.error)
        const lines = [`已创建 ${ok.length} 个独立主会话并开始并行执行：`]
        for (const t of ok) lines.push(`- ${t.sessionId} | ${t.title}`)
        for (const t of failed) lines.push(`- 创建失败（第 ${t.index + 1} 个）：${t.error}`)
        lines.push('', '它们完成后会自动把最终回复作为 [主会话回报] 新消息发回本会话；可继续做其他工作，不要轮询。也可用 main_session_send 追加指令。')
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const tasks = Array.isArray(args?.tasks) ? args.tasks : []
      if (tasks.length === 0) throw new Error('tasks 不能为空')
      if (tasks.length > maxTasks) throw new Error(`一次最多派发 ${maxTasks} 个任务，收到 ${tasks.length} 个`)
      for (let i = 0; i < tasks.length; i += 1) {
        const t = tasks[i]
        if (!t || typeof t.prompt !== 'string' || t.prompt.trim() === '') {
          throw new Error(`tasks[${i}].prompt 必须是非空字符串`)
        }
        if (t.title !== undefined && typeof t.title !== 'string') {
          throw new Error(`tasks[${i}].title 必须是字符串`)
        }
        if (t.agentPreset !== undefined && typeof t.agentPreset !== 'string') {
          throw new Error(`tasks[${i}].agentPreset 必须是字符串`)
        }
      }
      const parent = exec.agent
      const location = await resolveLocation(parent)
      const created = []
      for (let i = 0; i < tasks.length; i += 1) {
        const task = tasks[i]
        const title = task.title?.trim() || `主会话任务-${i + 1}`
        try {
          const createRequest = { ...location }
          if (task.agentPreset?.trim()) createRequest.agentPreset = task.agentPreset.trim()
          const createdValue = await controller.create(createRequest)
          const sessionId = createdValue.sessionId
          if (task.title?.trim()) {
            try {
              await controller.rename({ sessionId, title })
            } catch (error) {
              warn(`${name}: rename ${sessionId} failed: ${error instanceof Error ? error.message : String(error)}`)
            }
          }
          const state = await controller.state({ sessionId }, exec.signal)
          const startSeq = state?.cursor ?? -1
          const record = makeRecord({ sessionId, title, parent, startSeq })
          tracked.set(sessionId, record)
          try {
            await controller.prompt({
              requestId: randomUUID(),
              sessionId,
              mode: 'queue',
              content: [{ type: 'text', text: task.prompt }],
            }, exec.signal)
          } catch (error) {
            tracked.delete(sessionId)
            record.runId = null
            throw error
          }
          const run = resetRun(record, startSeq)
          armWatcher(record, run)
          created.push({ index: i, sessionId, title, status: 'running' })
        } catch (error) {
          created.push({ index: i, error: error instanceof Error ? error.message : String(error) })
        }
      }
      const okRecords = created.filter((t) => t.sessionId).map((t) => tracked.get(t.sessionId)).filter(Boolean)
      if (args?.wait === true && okRecords.length > 0) {
        const timeoutMs = clampInt(args.timeoutMs, DEFAULT_WAIT_MS, 1_000, MAX_WAIT_MS)
        const deadline = Date.now() + timeoutMs
        const sessions = await Promise.all(okRecords.map(async (record) => {
          const remaining = Math.max(1, deadline - Date.now())
          const done = await waitForRecord(record, remaining)
          return summarizeRecord(record, done !== null)
        }))
        return {
          wait: true,
          timedOut: sessions.some((s) => s.status === 'running'),
          tasks: created,
          sessions,
        }
      }
      return { wait: false, tasks: created }
    },
  }

  const sendDefinition = {
    name: 'main_session_send',
    description:
      'Send a follow-up prompt to a main session created by main_session_spawn (or another existing session id in this workspace).'
      + ' The session keeps its own conversation history. mode=queue (default) delivers after the current turn; mode=steer inserts before the next step if the session is busy.'
      + ' The session id is re-armed for completion reporting to this conversation.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId', 'prompt'],
      properties: {
        sessionId: { type: 'string', description: 'Target main session id.' },
        prompt: { type: 'string', description: 'Follow-up instruction or additional context.' },
        mode: {
          type: 'string',
          enum: ['queue', 'steer'],
          default: 'queue',
          description: 'queue = next turn; steer = before next step.',
        },
        title: { type: 'string', description: 'Optional new sidebar title.' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        const tail = value.reportToCaller === false ? '这是发给其他会话的消息，不会把它的完成回报改挂到本会话。' : '完成后仍会回报到本会话。'
        return [{ type: 'text', text: `已向主会话 ${value.sessionId} 发送消息（${value.mode}，状态 ${value.status}）。${tail}` }]
      },
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const sessionId = args?.sessionId
      const prompt = args?.prompt
      if (typeof sessionId !== 'string' || sessionId.trim() === '') throw new Error('sessionId 必须是非空字符串')
      if (typeof prompt !== 'string' || prompt.trim() === '') throw new Error('prompt 必须是非空字符串')
      const parent = exec.agent
      if (sessionId === parent.id) throw new Error('不能向当前自身会话发送派单消息')
      const mode = args.mode === 'steer' ? 'steer' : 'queue'
      let record = tracked.get(sessionId)
      let state
      try {
        state = await controller.state({ sessionId }, exec.signal)
      } catch (error) {
        throw new Error(`找不到会话 ${sessionId}: ${error instanceof Error ? error.message : String(error)}`)
      }
      // 子会话向父会话/更上级会话反馈时，只投递消息，不改写任何父子链接与回报目标。
      if (isAncestorOf(sessionId, parent.id)) {
        if (typeof args.title === 'string' && args.title.trim() !== '') {
          try { await controller.rename({ sessionId, title: args.title.trim() }) } catch (error) {
            warn(`${name}: rename ${sessionId} failed: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
        await controller.prompt({
          requestId: randomUUID(),
          sessionId,
          mode,
          content: [{ type: 'text', text: prompt }],
        }, exec.signal)
        return { sessionId, mode, status: 'sent', reportToCaller: false }
      }
      const linkedParentId = parentLinks[sessionId]
      const belongsToOther = linkedParentId !== undefined && linkedParentId !== parent.id
      if (!record) {
        if (belongsToOther) {
          // 同工作区兄弟会话/其他人已归属的会话：只投递消息，不改变它原来的父会话和回报目标。
          if (typeof args.title === 'string' && args.title.trim() !== '') {
            try { await controller.rename({ sessionId, title: args.title.trim() }) } catch (error) {
              warn(`${name}: rename ${sessionId} failed: ${error instanceof Error ? error.message : String(error)}`)
            }
          }
          await controller.prompt({
            requestId: randomUUID(),
            sessionId,
            mode,
            content: [{ type: 'text', text: prompt }],
          }, exec.signal)
          return { sessionId, mode, status: 'sent', reportToCaller: false }
        }
        record = makeRecord({ sessionId, title: args.title?.trim() || sessionId, parent, startSeq: state?.cursor ?? -1 })
        tracked.set(sessionId, record)
      }
      if (!belongsToOther) {
        if (record.parent?.id !== parent.id) record.parent = parent
        rememberParent(sessionId, parent.id)
      }
      if (record.controller) {
        try { record.controller.abort() } catch { /* ignore */ }
      }
      if (typeof args.title === 'string' && args.title.trim() !== '') {
        const title = args.title.trim()
        try {
          await controller.rename({ sessionId, title })
          record.title = title
        } catch (error) {
          warn(`${name}: rename ${sessionId} failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      const startSeq = state?.cursor ?? -1
      const run = resetRun(record, startSeq)
      try {
        await controller.prompt({
          requestId: randomUUID(),
          sessionId,
          mode,
          content: [{ type: 'text', text: prompt }],
        }, exec.signal)
      } catch (error) {
        record.status = 'failed'
        record.error = error instanceof Error ? error.message : String(error)
        record.doneAt = Date.now()
        try { record.resolveDone?.(record) } catch { /* ignore */ }
        throw error
      }
      armWatcher(record, run)
      return { sessionId, mode, status: record.status, title: record.title, reportToCaller: record.parent?.id === parent.id }
    },
  }

  const waitDefinition = {
    name: 'main_session_wait',
    description:
      'Wait until the given main sessions finish (or need input), or until timeoutMs elapses. Returns each session status and final reply text when finished.'
      + ' This is optional: by default results are pushed into this conversation automatically when sessions finish. If this wait call times out, later completion still triggers the normal callback.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionIds'],
      properties: {
        sessionIds: {
          type: 'array',
          minItems: 1,
          maxItems: 32,
          items: { type: 'string' },
          description: 'Session ids to wait for.',
        },
        timeoutMs: {
          type: 'integer',
          minimum: 1000,
          maximum: 600000,
          default: 30000,
          description: 'Maximum wait time for this tool call.',
        },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        const sessions = Array.isArray(value?.sessions) ? value.sessions : []
        return [{ type: 'text', text: sessions.map((s) => renderSessionBlock(s)).join('\n\n') }]
      },
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const ids = Array.isArray(args?.sessionIds) ? args.sessionIds.filter((id) => typeof id === 'string' && id.trim() !== '') : []
      if (ids.length === 0) throw new Error('sessionIds 不能为空')
      const timeoutMs = clampInt(args?.timeoutMs, 30_000, 1_000, MAX_WAIT_MS)
      const deadline = Date.now() + timeoutMs
      const sessions = await Promise.all(ids.map(async (sessionId) => {
        try {
          const record = await ensureTracked(sessionId, exec.agent, exec.signal)
          const remaining = Math.max(1, deadline - Date.now())
          const done = await waitForRecord(record, remaining)
          return summarizeRecord(record, done !== null)
        } catch (error) {
          return { sessionId, status: 'error', error: error instanceof Error ? error.message : String(error) }
        }
      }))
      return {
        timedOut: sessions.some((s) => s.status === 'running'),
        sessions,
      }
    },
  }

  const cancelDefinition = {
    name: 'main_session_cancel',
    description: 'Cancel the currently active turn of one or more main sessions without deleting their conversation history.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionIds'],
      properties: {
        sessionIds: {
          type: 'array',
          minItems: 1,
          maxItems: 32,
          items: { type: 'string' },
          description: 'Sessions whose active turn should be cancelled.',
        },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        const rows = Array.isArray(value?.results) ? value.results : []
        return [{ type: 'text', text: rows.map((r) => r.ok ? `已请求取消 ${r.sessionId}` : `取消失败 ${r.sessionId}: ${r.error}`).join('\n') }]
      },
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const ids = Array.isArray(args?.sessionIds) ? args.sessionIds.filter((id) => typeof id === 'string' && id.trim() !== '') : []
      if (ids.length === 0) throw new Error('sessionIds 不能为空')
      const results = []
      for (const sessionId of ids) {
        try {
          const record = tracked.get(sessionId)
          if (record) record.cancelled = true
          await controller.cancel({ sessionId })
          results.push({ sessionId, ok: true })
        } catch (error) {
          results.push({ sessionId, ok: false, error: error instanceof Error ? error.message : String(error) })
        }
      }
      return { results }
    },
  }

  const listDefinition = {
    name: 'main_session_list',
    description: 'List main sessions tracked by this plugin during this DSH run, with status, title, linked parent session, and final result if any.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        includeFinished: { type: 'boolean', default: true, description: 'Include completed/failed/cancelled sessions.' },
        includeText: { type: 'boolean', default: false, description: 'Include final reply text.' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        const rows = Array.isArray(value?.sessions) ? value.sessions : []
        if (rows.length === 0) return [{ type: 'text', text: '当前没有已跟踪的主会话。' }]
        return [{ type: 'text', text: rows.map((s) => `${s.sessionId} | ${s.title} | ${STATUS_LABELS[s.status] ?? s.status}`).join('\n') }]
      },
    },
    isConcurrencySafe: () => false,
    async execute(args) {
      const includeFinished = args?.includeFinished !== false
      const includeText = args?.includeText === true
      const records = [...tracked.values()].filter((r) => includeFinished || r.status === 'running')
      records.sort((a, b) => a.createdAt - b.createdAt)
      return { sessions: records.map((r) => summarizeRecord(r, includeText)) }
    },
  }

  function renderSessionBlock(s) {
    if (!s) return ''
    if (s.status === 'error') return `会话 ${s.sessionId}：${s.error}`
    const label = STATUS_LABELS[s.status] ?? s.status
    const lines = [`会话：${s.title}`, `session_id：${s.sessionId}`, `状态：${label}${s.reason ? ` (${s.reason})` : ''}`]
    if (s.error) lines.push(`错误：${s.error}`)
    if (s.finalText) lines.push('最终回复：', truncate(s.finalText, MAX_RESULT_CHARS))
    return lines.join('\n')
  }

  ctx.effect(() => {
    const disposeRoute = mountLinksRoute()
    const disposers = [
      ctx.tools.register(spawnDefinition),
      ctx.tools.register(sendDefinition),
      ctx.tools.register(waitDefinition),
      ctx.tools.register(cancelDefinition),
      ctx.tools.register(listDefinition),
    ]
    return () => {
      disposed = true
      for (const record of tracked.values()) {
        try { record.controller?.abort() } catch { /* ignore */ }
      }
      for (const dispose of disposers) {
        try { dispose() } catch { /* ignore */ }
      }
      try { disposeRoute() } catch { /* ignore */ }
    }
  })
}
