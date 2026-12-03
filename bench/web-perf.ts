// Benchmark: end-to-end web app hot paths (bootstrap, thread switching over SSE vs persistent
// WebSocket, live streaming over WebSocket, and client rendering helpers).
//
//   bun bench/web-perf.ts
//
// Uses synthetic data only (no real projects or conversations).
import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocket, WebSocketServer } from 'ws'

const dir = await mkdtemp(join(tmpdir(), 't3-mini-web-perf-'))
process.env.T3_MINI_DATA_DIR = dir
const now = Date.now()
const iso = (offset: number) => new Date(now - offset * 1000).toISOString()
const para =
  'The change keeps the existing behaviour and adds a fallback when the first attempt fails. ' +
  'Tests cover both paths, and the docs mention the new setting. '
const msg = (index: number, role: 'user' | 'assistant', length: number) => ({
  id: `m${index}`,
  role,
  text: para.repeat(Math.max(1, Math.round(length / para.length))),
  createdAt: iso(10_000 - index),
  ...(role === 'user' ? { turn: { claudeResumeAt: `e${index}` } } : {}),
})
const mkThread = (index: number, count: number) => ({
  id: `thread-${index}`,
  title: `Thread ${index}`,
  provider: 'claude',
  cwd: dir,
  model: 'opus',
  effort: 'medium',
  permissionMode: 'default',
  status: 'completed',
  createdAt: iso(100_000 + index),
  updatedAt: iso(index),
  messages: Array.from({ length: count }, (_, m) =>
    msg(m, m % 4 === 0 ? 'user' : 'assistant', m % 4 === 3 ? 2400 : 300),
  ),
  activities: Array.from({ length: 50 }, (_, a) => ({
    id: `a${a}`,
    label: 'Run',
    summary: `cmd ${a}`,
    startedAt: iso(100 - a),
    status: 'completed',
  })),
  approvals: [],
})
const threads = [
  mkThread(0, 400),
  mkThread(1, 200),
  mkThread(2, 200),
  ...Array.from({ length: 147 }, (_, i) => mkThread(i + 3, 24)),
]
await writeFile(join(dir, 'threads.json'), JSON.stringify(threads))
await writeFile(join(dir, 'projects.json'), JSON.stringify([]))

const { handleApi } = await import('../src/server/api')
const { attachEventsClient, eventsStreamPath } = await import('../src/server/events-stream')
const { getService } = await import('../src/server/service')
const { buildTurns, liveNote } = await import('../src/timeline')
const { markdownChunks } = await import('../src/markdown-chunks')
const { reuseItems, reuseThread } = await import('../src/reuse')
const { applyThreadPatch } = await import('../src/thread-patch')
const service = await getService()

// 1. /api/bootstrap (warm cache)
await handleApi(new Request('http://localhost:4016/api/bootstrap'))
const bTimes: number[] = []
for (let i = 0; i < 15; i++) {
  const t0 = performance.now()
  await handleApi(new Request('http://localhost:4016/api/bootstrap'))
  bTimes.push(performance.now() - t0)
}
const bootstrapMedianMs = [...bTimes].sort((a, b) => a - b)[bTimes.length >> 1]!

// 2. Thread switch: old way (GET /api/threads/:id + SSE reconnect) vs new way (WS subscribe)
let sseSwitchBytes = 0
const sseSwStart = performance.now()
for (let i = 0; i < 20; i++) {
  const id = `thread-${i % 3}`
  const r1 = await handleApi(new Request(`http://localhost:4016/api/threads/${id}`))
  sseSwitchBytes += (await r1.text()).length
  const ac = new AbortController()
  const r2 = await handleApi(
    new Request(`http://localhost:4016/api/events?patch=1&append=1&thread=${id}`, {
      signal: ac.signal,
    }),
  )
  const reader = r2.body!.getReader()
  const { value } = await reader.read()
  sseSwitchBytes += value?.byteLength ?? 0
  ac.abort()
}
const sseSwitchMs = (performance.now() - sseSwStart) / 20

// Persistent WebSocket server for thread switch + live streaming benchmark.
const wss = new WebSocketServer({ noServer: true })
const httpServer = createServer()
httpServer.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  const thread = url.searchParams.get('thread') || undefined
  wss.handleUpgrade(req, socket, head, (ws) => attachEventsClient(service, ws, thread))
})
await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
const port = (httpServer.address() as { port: number }).port

const openWs = (threadId: string) =>
  new Promise<{
    ws: WebSocket
    next: () => Promise<{ raw: string; data: Record<string, unknown> }>
  }>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${eventsStreamPath}?thread=${threadId}`, {
      headers: { Origin: `http://127.0.0.1:${port}` },
    })
    const q: { raw: string; data: Record<string, unknown> }[] = []
    const w: ((item: { raw: string; data: Record<string, unknown> }) => void)[] = []
    ws.on('message', (buf) => {
      const raw = String(buf)
      const item = { raw, data: JSON.parse(raw) as Record<string, unknown> }
      const fn = w.shift()
      if (fn) fn(item)
      else q.push(item)
    })
    const next = () =>
      q.length
        ? Promise.resolve(q.shift()!)
        : new Promise<{ raw: string; data: Record<string, unknown> }>((res) => w.push(res))
    ws.once('open', () => resolve({ ws, next }))
  })

const client = await openWs('thread-0')
const firstSnap = await client.next()
const revs = new Map<string, number>()
revs.set('thread-0', firstSnap.data.threadRev as number)
// Warm thread-1 and thread-2 once (cold subscribe over WS).
let wsColdBytes = 0
const wsColdStart = performance.now()
for (const id of ['thread-1', 'thread-2']) {
  client.ws.send(JSON.stringify({ type: 'subscribe', thread: id }))
  const msg = await client.next()
  wsColdBytes += msg.raw.length
  revs.set(id, msg.data.threadRev as number)
}
const wsColdMs = (performance.now() - wsColdStart) / 2

// Warm cache-hit thread switches over persistent WS (20 switches).
let wsWarmBytes = 0
const wsWarmStart = performance.now()
for (let i = 0; i < 20; i++) {
  const id = `thread-${i % 3}`
  const payload = JSON.stringify({ type: 'subscribe', thread: id, rev: revs.get(id) })
  wsWarmBytes += payload.length
  client.ws.send(payload)
  const ack = await client.next()
  wsWarmBytes += ack.raw.length
}
const wsWarmMs = (performance.now() - wsWarmStart) / 20

// 3. Live streaming over WebSocket (3 tabs, 600 updates, same workload as live-updates.ts)
client.ws.send(JSON.stringify({ type: 'subscribe', thread: 'thread-0', rev: revs.get('thread-0') }))
await client.next()
const tab2 = await openWs('thread-0')
await tab2.next()
const tab3 = await openWs('thread-0')
await tab3.next()

const open = service.get('thread-0')
const reply = { ...msg(400, 'assistant', 0), text: '' }
open.messages.push(reply)
open.status = 'working'
const notify = (scope?: string) =>
  (service as unknown as { notify(s?: string): void }).notify(scope)

let wsStreamBytes = 0
const wsStreamCpu = process.cpuUsage()
const wsStreamStart = performance.now()
let clientCopy = structuredClone(open)
for (let u = 0; u < 600; u++) {
  reply.text += 'More of the answer arrives here, a few words at a time. '
  open.updatedAt = new Date().toISOString()
  notify('thread-0')
  const [m1, m2, m3] = await Promise.all([client.next(), tab2.next(), tab3.next()])
  wsStreamBytes += m1.raw.length + m2.raw.length + m3.raw.length
  if (m1.data.threadPatch)
    clientCopy = applyThreadPatch(clientCopy, m1.data.threadPatch as never) ?? clientCopy
}
const wsStreamWallMs = performance.now() - wsStreamStart
const wsStreamUsed = process.cpuUsage(wsStreamCpu)
if (clientCopy.messages.at(-1)?.text !== reply.text)
  throw new Error('WS client copy diverged from server.')

client.ws.close()
tab2.ws.close()
tab3.ws.close()
await new Promise<void>((resolve) => httpServer.close(() => resolve()))

// 4. Client rendering hot paths (buildTurns, liveNote, markdownChunks, reuseItems, reuseThread)
const workingThread = structuredClone(open)
workingThread.status = 'working'
// Seed incremental cache once, then measure 200 streaming ticks where only the last message grows.
buildTurns(workingThread)
const t1 = performance.now()
for (let i = 0; i < 200; i++) {
  const nextMsgs = workingThread.messages.slice()
  nextMsgs[nextMsgs.length - 1] = {
    ...nextMsgs[nextMsgs.length - 1]!,
    text: nextMsgs[nextMsgs.length - 1]!.text + ' chunk',
  }
  buildTurns({ ...workingThread, messages: nextMsgs })
}
const buildTurnsMs = (performance.now() - t1) / 200

const longNote =
  Array.from({ length: 40 }, (_, i) => `Paragraph ${i}: ` + para.repeat(3)).join('\n\n') +
  '\n\nStreaming tail in progress'
const work = [
  { kind: 'note' as const, message: { ...open.messages[0]!, text: longNote }, at: iso(0) },
]
const t2 = performance.now()
for (let i = 0; i < 200; i++) liveNote(work)
const liveNoteMs = (performance.now() - t2) / 200

let md = ''
const mdPara = 'Here is a paragraph with **bold** and `code` and a [link](https://example.com).\n\n'
const t3 = performance.now()
for (let i = 0; i < 200; i++) {
  md += i % 4 === 0 ? mdPara : 'More words arriving in the current paragraph. '
  markdownChunks(md)
}
const mdChunksMs = (performance.now() - t3) / 200

const list1 = service.list()
const list2 = JSON.parse(JSON.stringify(list1))
list2[0].updatedAt = new Date().toISOString()
const t4 = performance.now()
for (let i = 0; i < 200; i++) reuseItems(list1, list2)
const reuseListMs = (performance.now() - t4) / 200

const th2 = { ...open, messages: open.messages.slice() }
th2.messages[399] = { ...th2.messages[399]!, text: th2.messages[399]!.text + ' more' }
const t5 = performance.now()
for (let i = 0; i < 200; i++) reuseThread(open, th2)
const reuseThreadMs = (performance.now() - t5) / 200

console.log(
  JSON.stringify(
    {
      bootstrapMedianMs: +bootstrapMedianMs.toFixed(3),
      threadSwitchSseMs: +sseSwitchMs.toFixed(2),
      threadSwitchSseKB: +(sseSwitchBytes / 20 / 1024).toFixed(1),
      threadSwitchWsColdMs: +wsColdMs.toFixed(2),
      threadSwitchWsColdKB: +(wsColdBytes / 2 / 1024).toFixed(1),
      threadSwitchWsWarmMs: +wsWarmMs.toFixed(3),
      threadSwitchWsWarmKB: +(wsWarmBytes / 20 / 1024).toFixed(3),
      wsStream3Tabs600Updates: {
        cpuMsPerUpdate: +((wsStreamUsed.user + wsStreamUsed.system) / 1000 / 600).toFixed(3),
        wallMs: Math.round(wsStreamWallMs),
        kbSentPerUpdate: +(wsStreamBytes / 1024 / 600).toFixed(2),
      },
      buildTurnsStreamingMs: +buildTurnsMs.toFixed(4),
      liveNoteMs: +liveNoteMs.toFixed(4),
      markdownChunksMs: +mdChunksMs.toFixed(4),
      reuseListMs: +reuseListMs.toFixed(4),
      reuseThreadMs: +reuseThreadMs.toFixed(4),
    },
    null,
    2,
  ),
)

await service.close()
await rm(dir, { recursive: true, force: true })
process.exit(0)
