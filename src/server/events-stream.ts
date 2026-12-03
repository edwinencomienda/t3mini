import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer } from 'ws'
import { onAppUpdate } from './app-update'
import { onProviderUpdates } from './cli-updates'
import { invalidateDynamicBatch, LiveConnection, type Service } from './live-updates'
import { getService } from './service'

// Persistent WebSocket for live updates (/api/events/ws): keeps one open connection per browser
// tab across thread switches instead of tearing down EventSource and resending the whole
// workspace snapshot on every click. Switching threads sends a ~50-byte subscribe message; if the
// client's cached revision still matches, the server replies with a ~45-byte unchanged ack and
// seeds ThreadDiff so streaming updates arrive immediately as append-only patches.
//
// SSE (/api/events) remains fully supported for the iOS app, hub-watch, and fallback.

export const eventsStreamPath = '/api/events/ws'
const maxBufferedBytes = 4 * 1024 * 1024
const pingEveryMs = 25_000

// Same security rules as checkRequest() and dictation-stream.ts: loopback host and exact
// same-origin only. Paired devices reach it through the phone-access gateway (remote.ts), which
// authenticates their session cookie and rewrites Host/Origin to the loopback app's own.
export function allowedEventsUpgrade(request: IncomingMessage) {
  const host = request.headers.host ?? ''
  let url: URL
  try {
    url = new URL(request.url ?? '/', `http://${host}`)
  } catch {
    return false
  }
  return (
    url.pathname === eventsStreamPath &&
    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) &&
    request.headers.origin === `http://${host}`
  )
}

const server = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 })

export function handleEventsUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer) {
  const refuse = (status: string) =>
    socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
  if (!allowedEventsUpgrade(request)) return refuse('403 Forbidden')
  const url = new URL(request.url ?? '/', 'http://localhost')
  const initialThread = url.searchParams.get('thread') || undefined
  const revParam = url.searchParams.get('rev')
  const initialRev = revParam !== null && /^\d+$/.test(revParam) ? Number(revParam) : undefined
  void getService().then(
    (service) => {
      server.handleUpgrade(request, socket, head, (client) =>
        attachEventsClient(service, client, initialThread, initialRev),
      )
    },
    () => refuse('503 Service Unavailable'),
  )
}

export function attachEventsClient(
  service: Service,
  client: WebSocket,
  initialThread?: string,
  initialRev?: number,
) {
  const conn = new LiveConnection(service, {
    patches: true,
    append: true,
    includeRev: true,
    threadId: initialThread,
  })
  const send = (payload: string) => {
    if (client.readyState !== WebSocket.OPEN) return
    if (client.bufferedAmount > maxBufferedBytes) {
      cleanup()
      client.terminate()
      return
    }
    client.send(payload)
  }

  // If the client connected with an initial thread, handle cache-hit or missing cleanly before
  // pushing the initial workspace snapshot.
  let initialExtra: string | undefined
  if (initialThread) {
    const existing = service.store.threads.get(initialThread)
    if (!existing) {
      conn.threadId = undefined
      initialExtra = JSON.stringify({ threadMissing: initialThread })
    } else if (initialRev !== undefined && initialRev === service.threadRev(initialThread)) {
      conn.diff.adopt(existing)
      initialExtra = JSON.stringify({ threadUnchanged: initialThread, threadRev: initialRev })
    }
  }

  const push = () => {
    try {
      const payload = conn.nextPayload()
      if (payload) send(payload)
    } catch {
      cleanup()
    }
  }

  const pushDynamic = () => {
    invalidateDynamicBatch()
    push()
  }
  const unsubscribe = service.subscribe(push)
  const unwatchApp = onAppUpdate(pushDynamic)
  const unwatchProviders = onProviderUpdates(pushDynamic)
  const unwatchMachines = service.hub?.onUpdates?.(pushDynamic) ?? (() => {})

  let alive = true
  client.on('pong', () => {
    alive = true
  })
  const heartbeat = setInterval(() => {
    if (!alive) {
      cleanup()
      client.terminate()
      return
    }
    alive = false
    try {
      client.ping()
    } catch {
      cleanup()
    }
  }, pingEveryMs)
  heartbeat.unref?.()

  let cleaned = false
  const cleanup = () => {
    if (cleaned) return
    cleaned = true
    unsubscribe()
    unwatchApp()
    unwatchProviders()
    unwatchMachines()
    clearInterval(heartbeat)
  }

  client.on('close', cleanup)
  client.on('error', cleanup)
  client.on('message', (raw, isBinary) => {
    if (isBinary) return
    let message: { type?: unknown; thread?: unknown; rev?: unknown }
    try {
      message = JSON.parse(String(raw))
    } catch {
      return
    }
    if (message.type === 'ping') {
      send('{"type":"pong"}')
      return
    }
    if (message.type === 'subscribe') {
      const id =
        typeof message.thread === 'string' &&
        message.thread.length > 0 &&
        message.thread.length <= 200
          ? message.thread
          : undefined
      const rev =
        typeof message.rev === 'number' && Number.isInteger(message.rev) ? message.rev : undefined
      const reply = conn.subscribeThread(id, rev)
      if (reply) send(reply)
    }
  })

  if (initialExtra) send(initialExtra)
  push()
}

// Exposes the upgrade handler to the HTTP servers (vite.config.ts and app-server.mjs) without
// their having to import TypeScript server code directly.
export function registerEventsStream() {
  ;(globalThis as { t3MiniEventsUpgrade?: typeof handleEventsUpgrade }).t3MiniEventsUpgrade =
    handleEventsUpgrade
}
