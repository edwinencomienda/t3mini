import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import { applyThreadPatch, type ThreadPatch } from '../thread-patch'
import type { Thread } from '../types'
import { allowedEventsUpgrade, attachEventsClient, eventsStreamPath } from './events-stream'
import { AgentService } from './service'
import { ThreadStore } from './store'

const upgradeRequest = (url: string, host: string, origin?: string) =>
  ({ url, headers: { host, ...(origin === undefined ? {} : { origin }) } }) as never

describe('allowedEventsUpgrade', () => {
  it('accepts loopback same-origin upgrades and rejects foreign or cross-origin ones', () => {
    expect(
      allowedEventsUpgrade(
        upgradeRequest(`${eventsStreamPath}?thread=a`, '127.0.0.1:4016', 'http://127.0.0.1:4016'),
      ),
    ).toBe(true)
    expect(
      allowedEventsUpgrade(
        upgradeRequest(eventsStreamPath, 'localhost:4016', 'http://localhost:4016'),
      ),
    ).toBe(true)
    expect(
      allowedEventsUpgrade(
        upgradeRequest(eventsStreamPath, '127.0.0.1:4016', 'https://example.com'),
      ),
    ).toBe(false)
    expect(
      allowedEventsUpgrade(upgradeRequest(eventsStreamPath, '127.0.0.1:4016', undefined)),
    ).toBe(false)
    expect(
      allowedEventsUpgrade(
        upgradeRequest(eventsStreamPath, 'attacker.test:4016', 'http://attacker.test:4016'),
      ),
    ).toBe(false)
    expect(
      allowedEventsUpgrade(upgradeRequest('/api/other', '127.0.0.1:4016', 'http://127.0.0.1:4016')),
    ).toBe(false)
  })
})

describe('persistent WebSocket live events', () => {
  let directory = ''
  let service: AgentService | undefined
  let httpServer: ReturnType<typeof createServer> | undefined

  afterEach(async () => {
    if (httpServer) {
      await new Promise<void>((resolve) => httpServer!.close(() => resolve()))
      httpServer = undefined
    }
    if (service) {
      await service.close()
      service = undefined
    }
    if (directory) {
      await rm(directory, { recursive: true, force: true })
      directory = ''
    }
  })

  it('streams append patches, switches threads without resending the workspace, and acks unchanged cache hits', async () => {
    directory = await mkdtemp(join(tmpdir(), 't3-mini-ws-test-'))
    const store = new ThreadStore(join(directory, 'threads.json'))
    service = new AgentService(store)
    const now = new Date().toISOString()
    const mkThread = (id: string, text: string): Thread => ({
      id,
      title: `Thread ${id}`,
      provider: 'claude',
      cwd: directory,
      model: 'opus',
      effort: 'medium',
      permissionMode: 'full-access',
      status: 'working',
      createdAt: now,
      updatedAt: now,
      messages: [
        { id: `${id}-u0`, role: 'user', text: 'Hello', createdAt: now },
        { id: `${id}-a0`, role: 'assistant', text, createdAt: now },
      ],
      activities: [],
      approvals: [],
    })
    const first = mkThread('t1', 'Start')
    const second = mkThread('t2', 'Second')
    store.threads.set(first.id, first)
    store.threads.set(second.id, second)

    const wss = new WebSocketServer({ noServer: true })
    httpServer = createServer()
    httpServer.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const thread = url.searchParams.get('thread') || undefined
      const rev = url.searchParams.get('rev')
      wss.handleUpgrade(req, socket, head, (ws) =>
        attachEventsClient(service!, ws, thread, rev ? Number(rev) : undefined),
      )
    })
    await new Promise<void>((resolve) => httpServer!.listen(0, '127.0.0.1', resolve))
    const port = (httpServer.address() as { port: number }).port

    const ws = new WebSocket(`ws://127.0.0.1:${port}${eventsStreamPath}?thread=t1`, {
      headers: { Origin: `http://127.0.0.1:${port}` },
    })
    const queue: Record<string, unknown>[] = []
    const waiters: ((msg: Record<string, unknown>) => void)[] = []
    ws.on('message', (data) => {
      const parsed = JSON.parse(String(data)) as Record<string, unknown>
      const waiter = waiters.shift()
      if (waiter) waiter(parsed)
      else queue.push(parsed)
    })
    const nextMsg = () =>
      queue.length
        ? Promise.resolve(queue.shift()!)
        : new Promise<Record<string, unknown>>((resolve) => waiters.push(resolve))

    // 1. Initial snapshot includes workspace + t1 + threadRev.
    const initial = await nextMsg()
    expect(Array.isArray(initial.threads)).toBe(true)
    expect((initial.thread as Thread).id).toBe('t1')
    expect(typeof initial.threadRev).toBe('number')
    let localT1 = initial.thread as Thread

    // 2. Streaming updates arrive as append-only threadPatch (after the first change).
    const notify = (scope?: string) =>
      (service as unknown as { notify(s?: string): void }).notify(scope)
    first.messages[1]!.text += 'ing'
    first.updatedAt = new Date().toISOString()
    notify('t1')
    const p1 = await nextMsg()
    expect(p1.threadPatch).toBeDefined()
    expect(p1.threads).toBeUndefined()
    localT1 = applyThreadPatch(localT1, p1.threadPatch as ThreadPatch)!
    expect(localT1.messages[1]!.text).toBe('Starting')

    first.messages[1]!.text += ' now'
    first.updatedAt = new Date().toISOString()
    notify('t1')
    const p2 = await nextMsg()
    const patch2 = p2.threadPatch as ThreadPatch
    expect(patch2.messages?.appended).toEqual([[1, 8, ' now']])
    localT1 = applyThreadPatch(localT1, patch2)!
    expect(localT1.messages[1]!.text).toBe('Starting now')
    const revT1 = p2.threadRev as number

    // 3. Switch to t2: gets t2 WITHOUT resending threads/projects.
    ws.send(JSON.stringify({ type: 'subscribe', thread: 't2' }))
    const switched = await nextMsg()
    expect((switched.thread as Thread).id).toBe('t2')
    expect(switched.threads).toBeUndefined()
    expect(switched.projects).toBeUndefined()

    // 4. Switch back to t1 with its cached revision: gets tiny threadUnchanged ack (no thread body).
    ws.send(JSON.stringify({ type: 'subscribe', thread: 't1', rev: revT1 }))
    const unchanged = await nextMsg()
    expect(unchanged).toEqual({ threadUnchanged: 't1', threadRev: revT1 })

    // 5. Next mutation on t1 still arrives as a patch (diff.adopt seeded it).
    first.messages[1]!.text += '!'
    first.updatedAt = new Date().toISOString()
    notify('t1')
    const p3 = await nextMsg()
    expect(p3.threadPatch).toBeDefined()
    localT1 = applyThreadPatch(localT1, p3.threadPatch as ThreadPatch)!
    expect(localT1.messages[1]!.text).toBe('Starting now!')

    // 6. Missing thread gets threadMissing.
    ws.send(JSON.stringify({ type: 'subscribe', thread: 'does-not-exist' }))
    const missing = await nextMsg()
    expect(missing).toEqual({ threadMissing: 'does-not-exist' })

    // 7. Ping / pong.
    ws.send(JSON.stringify({ type: 'ping' }))
    expect(await nextMsg()).toEqual({ type: 'pong' })

    ws.close()
  })
})
