import { defaultRestOf, ThreadDiff, type ThreadRest } from '../thread-patch'
import type { Thread } from '../types'
import { latestAppUpdate } from './app-update'
import { latestProviderUpdates } from './cli-updates'
import type { getService } from './service'

export type Service = Awaited<ReturnType<typeof getService>>

// A streaming reply bumps its thread's updatedAt on every update, which would resend the whole
// thread list to every tab ten times a second, though the sidebar shows those times to the
// minute. A list that differs from the last one sent only in updatedAt waits up to
// `listTimesEvery`; any other change (status, title, unread, a new thread) goes out at once.
export const listTimesEvery = 5_000

// The list's JSON without its updatedAt values (used when ListPacer.hold() is given raw JSON).
let lastList: { json: string; shape: string } | undefined
const listShape = (json: string) => {
  if (lastList?.json !== json) lastList = { json, shape: json.replace(/"updatedAt":"[^"]*"/g, '') }
  return lastList.shape
}

export class ListPacer {
  private shape?: string | number
  private sentAt = -Infinity
  // True: leave the list (its JSON, as sent) out of this update.
  hold(json: string, now = Date.now()) {
    const shape = listShape(json)
    if (shape === this.shape && now - this.sentAt < listTimesEvery) return true
    this.shape = shape
    this.sentAt = now
    return false
  }
  // Fast path when the server already tracks whether anything other than updatedAt changed
  // (`service.listShapeVersion`): skips JSON.stringify and the regex entirely while held.
  holdShape(shape: number | string, now = Date.now()) {
    if (shape === this.shape && now - this.sentAt < listTimesEvery) return true
    this.shape = shape
    this.sentAt = now
    return false
  }
}

// Live updates send each tab only the parts of the snapshot that changed since its last update
// (the whole snapshot on connect). While another thread streams, a tab gets its thread list but
// not its own open thread again, and nothing at all when none of its parts changed. Missing keys
// mean "unchanged". `sent` is the connection's memory: each part as last sent.
// extra: parts sent as they are, every time (already diffed, like the open thread's patch).
export function changedParts(
  sent: Map<string, string>,
  snapshot: Record<string, unknown>,
  extra: Record<string, unknown> = {},
  stringify: (value: unknown) => string = (value) => JSON.stringify(value ?? null),
) {
  const parts: string[] = []
  for (const [key, value] of Object.entries(snapshot)) {
    const json = stringify(value)
    if (sent.get(key) === json) continue
    sent.set(key, json)
    parts.push(`${JSON.stringify(key)}:${json}`)
  }
  for (const [key, value] of Object.entries(extra))
    parts.push(`${JSON.stringify(key)}:${JSON.stringify(value ?? null)}`)
  return parts.length ? `{${parts.join(',')}}` : undefined
}

const sseEncoder = new TextEncoder()
const keepaliveFrame = sseEncoder.encode(': keepalive\n\n')
const emptyArray: readonly unknown[] = []

// Live updates: every open tab handles the same notification, so they share one base snapshot
// (threads, projects, processes…) regardless of which thread each tab has open, serialize each
// object once, extract thread metadata once, and encode identical SSE frames once. Kept for one
// notification only: a new one (service.version) or the next microtask starts over.
type SharedBatch = {
  version: number
  base?: ReturnType<Service['baseSnapshot']>
  json: WeakMap<object, string>
  rests: WeakMap<Thread, ThreadRest>
  sseFrames: Map<string, Uint8Array>
  // Cached JSON for the snapshot's non-thread keys (computed once per notification across tabs).
  keyJson: Map<string, string>
}
let shared: SharedBatch | undefined

export function sharedUpdate(service: Service): SharedBatch {
  if (!shared || shared.version !== service.version) {
    const current: SharedBatch = {
      version: service.version,
      json: new WeakMap<object, string>(),
      rests: new WeakMap<Thread, ThreadRest>(),
      sseFrames: new Map<string, Uint8Array>(),
      keyJson: new Map<string, string>(),
    }
    shared = current
    queueMicrotask(() => {
      if (shared === current) shared = undefined
    })
  }
  return shared
}

export function invalidateDynamicBatch() {
  if (!shared) return
  shared.keyJson.delete('providerUpdates')
  shared.keyJson.delete('appUpdate')
  shared.keyJson.delete('machineUpdates')
}

export function sharedJson(service: Service, value: unknown): string {
  if (typeof value !== 'object' || value === null) return JSON.stringify(value ?? null)
  const cache = sharedUpdate(service).json
  let json = cache.get(value)
  if (json === undefined) cache.set(value, (json = JSON.stringify(value)))
  return json
}

export function sharedRest(service: Service, thread: Thread): ThreadRest {
  const cache = sharedUpdate(service).rests
  let rest = cache.get(thread)
  if (rest === undefined) cache.set(thread, (rest = defaultRestOf(thread)))
  return rest
}

export function encodeSseFrame(service: Service, payload: string): Uint8Array {
  const frames = sharedUpdate(service).sseFrames
  let bytes = frames.get(payload)
  if (!bytes) {
    bytes = sseEncoder.encode(`data: ${payload}\n\n`)
    frames.set(payload, bytes)
  }
  return bytes
}

export function sseKeepalive(): Uint8Array {
  return keepaliveFrame
}

// Per-connection state for live updates (used by both SSE /api/events and WS /api/events/ws).
// Tracks both reference identity (for immutable-by-reference keys like projects, ui, primitives)
// and last-sent JSON strings, avoiding JSON.stringify completely on unchanged parts.
export class LiveConnection {
  private sentJson = new Map<string, string>()
  private sentRef = new Map<string, unknown>()
  private pacer = new ListPacer()
  readonly diff: ThreadDiff
  threadId: string | undefined

  constructor(
    private service: Service,
    private options: {
      patches: boolean
      append: boolean
      includeRev?: boolean
      threadId?: string
    },
  ) {
    this.threadId = options.threadId
    this.diff = new ThreadDiff(
      (value) => sharedJson(service, value),
      options.append,
      (thread) => sharedRest(service, thread),
    )
  }

  // Computes the JSON payload for this connection on a notification, or undefined if nothing
  // changed for this tab.
  nextPayload(): string | undefined {
    const service = this.service
    const batch = sharedUpdate(service)
    const base = (batch.base ??= service.baseSnapshot())
    const parts: string[] = []

    const checkRef = (key: string, value: unknown, quotedKey: string) => {
      const normalized = value ?? null
      if (this.sentRef.has(key) && this.sentRef.get(key) === normalized) return
      let json = batch.keyJson.get(key)
      if (json === undefined) {
        json = sharedJson(service, normalized)
        batch.keyJson.set(key, json)
      }
      this.sentRef.set(key, normalized)
      if (this.sentJson.get(key) === json) return
      this.sentJson.set(key, json)
      parts.push(`${quotedKey}:${json}`)
    }

    const checkJson = (key: string, value: unknown, quotedKey: string) => {
      let json = batch.keyJson.get(key)
      if (json === undefined) {
        json = sharedJson(service, value ?? null)
        batch.keyJson.set(key, json)
      }
      if (this.sentJson.get(key) === json) return
      this.sentJson.set(key, json)
      parts.push(`${quotedKey}:${json}`)
    }

    // Immutable-by-reference keys (projects, ui, primitives) skip JSON.stringify in O(1).
    checkRef('projects', base.projects, '"projects"')
    checkRef('ui', base.ui, '"ui"')
    checkRef('activeTab', base.activeTab, '"activeTab"')
    checkRef('persistenceError', base.persistenceError, '"persistenceError"')

    // Small dynamic lists: serialized at most once per notification across all tabs.
    checkJson('processes', base.processes, '"processes"')
    checkJson('browsers', base.browsers, '"browsers"')

    // Updates (app/provider/machine): cached per microtask batch unless explicitly invalidated.
    const checkDynamic = (key: string, value: unknown, quotedKey: string) => {
      if (value === emptyArray) {
        if (this.sentJson.get(key) === '[]') return
        this.sentJson.set(key, '[]')
        parts.push(`${quotedKey}:[]`)
        return
      }
      let json = batch.keyJson.get(key)
      if (json === undefined) {
        json = JSON.stringify(value ?? null)
        batch.keyJson.set(key, json)
      }
      if (this.sentJson.get(key) === json) return
      this.sentJson.set(key, json)
      parts.push(`${quotedKey}:${json}`)
    }
    checkDynamic('providerUpdates', latestProviderUpdates(), '"providerUpdates"')
    checkDynamic('appUpdate', latestAppUpdate(), '"appUpdate"')
    checkDynamic('machineUpdates', service.hub?.updates?.() ?? emptyArray, '"machineUpdates"')

    // Thread list: paced when only updatedAt changed using O(1) listShapeVersion.
    if (!this.pacer.holdShape(service.listShapeVersion)) {
      checkRef('threads', base.threads, '"threads"')
    }

    // Open thread (whole or patched).
    const thread = this.threadId ? (service.store.threads.get(this.threadId) ?? null) : null
    if (this.options.patches) {
      const delta = this.diff.next(thread)
      if (delta) {
        if ('threadPatch' in delta) {
          parts.push(`"threadPatch":${JSON.stringify(delta.threadPatch)}`)
          if (this.options.includeRev && thread)
            parts.push(`"threadRev":${service.threadRev(thread.id)}`)
        } else {
          parts.push(`"thread":${sharedJson(service, delta.thread)}`)
          if (this.options.includeRev && delta.thread)
            parts.push(`"threadRev":${service.threadRev(delta.thread.id)}`)
        }
      }
    } else {
      const json = sharedJson(service, thread)
      if (this.sentJson.get('thread') !== json) {
        this.sentJson.set('thread', json)
        parts.push(`"thread":${json}`)
      }
    }

    return parts.length ? `{${parts.join(',')}}` : undefined
  }

  // Switches the watched thread on an existing persistent WebSocket without resending the
  // workspace snapshot. When `knownRev` matches the server's per-thread revision, the client's
  // cached copy is still exact: seeds ThreadDiff and returns a tiny `threadUnchanged` ack.
  subscribeThread(id: string | undefined, knownRev?: number): string | undefined {
    this.threadId = id
    if (!id) {
      this.diff.next(null)
      return undefined
    }
    const thread = this.service.store.threads.get(id)
    if (!thread) {
      this.diff.next(null)
      return JSON.stringify({ threadMissing: id })
    }
    const rev = this.service.threadRev(id)
    if (knownRev !== undefined && knownRev === rev) {
      this.diff.adopt(thread)
      return JSON.stringify({ threadUnchanged: id, threadRev: rev })
    }
    const delta = this.diff.next(thread)
    if (!delta) return JSON.stringify({ threadUnchanged: id, threadRev: rev })
    if ('threadPatch' in delta)
      return JSON.stringify({ threadPatch: delta.threadPatch, threadRev: rev })
    return `{"thread":${sharedJson(this.service, delta.thread)},"threadRev":${rev}}`
  }
}
