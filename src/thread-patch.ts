import type { Thread } from './types'

// Live updates for the open thread (/api/events): instead of the whole thread (hundreds of KB
// in a long one) ten times a second while a reply streams, each tab gets the full thread once
// and then only what changed: the thread's own fields when any of them changed, and the messages
// and steps that differ, by position. Shared by the server (ThreadDiff) and the browser
// (applyThreadPatch).

// A list's new length and the items that differ from the previous list, by index. Items past the
// old end are always included, so the list can be rebuilt from the previous one.
export type ListPatch<T> = { count: number; changed: [number, T][] }
type Message = Thread['messages'][number]
// For tabs that ask (`append=1`): a message whose only change is more text at the end comes as
// [index, length it had, the new text] instead of whole, so a streaming reply costs what it
// grew by, not its whole length, on every update.
export type MessagesPatch = ListPatch<Message> & { appended?: [number, number, string][] }
type Rest = Omit<Thread, 'messages' | 'activities'>
export type ThreadPatch = {
  id: string
  // Every field but the lists, whole, when any of them changed.
  rest?: Rest
  messages?: MessagesPatch
  activities?: ListPatch<Thread['activities'][number]>
}
// A message's JSON without its text: equal shapes mean only the text changed.
const shapeOf = (message: Message) => JSON.stringify({ ...message, text: '' })

type Activity = Thread['activities'][number]
type TurnCheckpoint = NonNullable<Message['turn']>
type TurnSnap =
  | undefined
  | string
  | {
      fresh: TurnCheckpoint['fresh']
      claudeResumeAt: TurnCheckpoint['claudeResumeAt']
      claudePrompt: TurnCheckpoint['claudePrompt']
      codexTurn: TurnCheckpoint['codexTurn']
    }
type MessageEntry = {
  ref: Message
  id: string
  role: Message['role']
  text: string
  createdAt: string
  queued: Message['queued']
  unsent: Message['unsent']
  rewindFailed: Message['rewindFailed']
  answered: Message['answered']
  provider: Message['provider']
  endsReply: Message['endsReply']
  turn: TurnSnap
  // Serialized nested fields only (blocks, todos, attachments, report, handoff) — never text.
  nestedJson?: string
}
type ActivityEntry =
  | {
      ref: Activity
      json?: undefined
      id: string
      label: string
      summary: Activity['summary']
      title: Activity['title']
      startedAt: Activity['startedAt']
      todo: Activity['todo']
      browser: Activity['browser']
      detail: Activity['detail']
      output: Activity['output']
      status: Activity['status']
      agent: Activity['agent']
    }
  | { ref: Activity; json: string }

const hasNestedMessage = (m: Message) =>
  Boolean(m.blocks || m.todos || m.attachments || m.report || m.handoff)
const snapTurn = (turn: Message['turn']): TurnSnap => {
  if (!turn || typeof turn === 'string') return turn
  return {
    fresh: turn.fresh,
    claudeResumeAt: turn.claudeResumeAt,
    claudePrompt: turn.claudePrompt,
    codexTurn: turn.codexTurn,
  }
}
const sameTurn = (a: TurnSnap, b: Message['turn']) => {
  if (a === b) return true
  if (!a || !b || typeof a === 'string' || typeof b === 'string') return false
  return (
    a.fresh === b.fresh &&
    a.claudeResumeAt === b.claudeResumeAt &&
    a.claudePrompt === b.claudePrompt &&
    a.codexTurn === b.codexTurn
  )
}
const nestedOf = (m: Message) =>
  JSON.stringify([m.blocks, m.todos, m.attachments, m.report, m.handoff])
const samePlainFields = (a: MessageEntry, b: Message) =>
  a.id === b.id &&
  a.role === b.role &&
  a.createdAt === b.createdAt &&
  a.queued === b.queued &&
  a.unsent === b.unsent &&
  a.rewindFailed === b.rewindFailed &&
  a.answered === b.answered &&
  a.provider === b.provider &&
  a.endsReply === b.endsReply &&
  sameTurn(a.turn, b.turn)
const samePlainActivity = (a: Extract<ActivityEntry, { json?: undefined }>, b: Activity) =>
  !b.compact &&
  a.id === b.id &&
  a.label === b.label &&
  a.summary === b.summary &&
  a.title === b.title &&
  a.startedAt === b.startedAt &&
  a.todo === b.todo &&
  a.browser === b.browser &&
  a.detail === b.detail &&
  a.output === b.output &&
  a.status === b.status &&
  a.agent === b.agent

export type ThreadRest = { rest: Rest; json: string }
export const defaultRestOf = (thread: Thread): ThreadRest => {
  const { messages: _m, activities: _a, ...rest } = thread
  return { rest, json: JSON.stringify(rest) }
}

type SentMessage = {
  // Plain messages compare scalar fields directly without serializing; nested ones use shapeOf.
  plain?: MessageEntry
  shape?: string
  text: string
}

// What one tab was last sent, for the next diff.
export class ThreadDiff {
  private started = false
  private id: string | undefined
  private rest = ''
  private messages: MessageEntry[] = []
  private activities: ActivityEntry[] = []
  // Messages as last sent, by index, for appends: their shape and text. Only messages that
  // changed are kept (in practice the one streaming).
  private sentMessages = new Map<number, SentMessage>()
  // stringify: how messages and steps are serialized; the server shares one cache between tabs
  // within an update, so each message is serialized once, not once per tab.
  // append: send messages that only grew as appends (the tab asked for them).
  // restOf: extracts and serializes the non-list fields (shared across tabs in one notification).
  constructor(
    private stringify: (value: object) => string = JSON.stringify,
    private append = false,
    private restOf: (thread: Thread) => ThreadRest = defaultRestOf,
  ) {}

  private snapMessage(m: Message): MessageEntry {
    return {
      ref: m,
      id: m.id,
      role: m.role,
      text: m.text,
      createdAt: m.createdAt,
      queued: m.queued,
      unsent: m.unsent,
      rewindFailed: m.rewindFailed,
      answered: m.answered,
      provider: m.provider,
      endsReply: m.endsReply,
      turn: snapTurn(m.turn),
      ...(hasNestedMessage(m) ? { nestedJson: nestedOf(m) } : {}),
    }
  }
  private snapActivity(a: Activity): ActivityEntry {
    if (a.compact) return { ref: a, json: this.stringify(a) }
    return {
      ref: a,
      id: a.id,
      label: a.label,
      summary: a.summary,
      title: a.title,
      startedAt: a.startedAt,
      todo: a.todo,
      browser: a.browser,
      detail: a.detail,
      output: a.output,
      status: a.status,
      agent: a.agent,
    }
  }

  // Seeds the diff with a thread the client already holds (e.g. a cache hit on WebSocket
  // subscribe), so the next change goes out as a patch without resending the whole thread.
  adopt(thread: Thread) {
    const { json: restJson } = this.restOf(thread)
    this.started = true
    this.id = thread.id
    this.rest = restJson
    this.messages = thread.messages.map((item) => this.snapMessage(item))
    this.activities = thread.activities.map((item) => this.snapActivity(item))
    this.sentMessages.clear()
  }

  // What to send this time: the whole thread (first time, or another thread), a patch, or
  // nothing when nothing changed.
  next(
    thread: Thread | null,
  ): { thread: Thread | null } | { threadPatch: ThreadPatch } | undefined {
    if (!thread) {
      const send = !this.started || this.id !== undefined
      this.started = true
      this.id = undefined
      return send ? { thread: null } : undefined
    }
    const { rest, json: restJson } = this.restOf(thread)
    const { messages, activities } = thread
    if (!this.started || this.id !== thread.id) {
      this.started = true
      this.id = thread.id
      this.rest = restJson
      this.messages = messages.map((item) => this.snapMessage(item))
      this.activities = activities.map((item) => this.snapActivity(item))
      this.sentMessages.clear()
      return { thread }
    }
    const patch: ThreadPatch = { id: thread.id }
    if (restJson !== this.rest) {
      this.rest = restJson
      patch.rest = rest
    }
    const messagesPatch = this.diffMessages(messages)
    if (messagesPatch && this.append) this.appends(messages, messagesPatch)
    if (messagesPatch) patch.messages = messagesPatch
    const activitiesPatch = this.diffActivities(activities)
    if (activitiesPatch) patch.activities = activitiesPatch
    return patch.rest || patch.messages || patch.activities ? { threadPatch: patch } : undefined
  }

  private diffMessages(items: Message[]): ListPatch<Message> | undefined {
    const previous = this.messages
    const len = items.length
    const prevLen = previous.length
    let changed: [number, Message][] | undefined
    const sameLen = len === prevLen
    const next = sameLen ? previous : new Array<MessageEntry>(len)
    for (let index = 0; index < len; index++) {
      const item = items[index]!
      const prev = index < prevLen ? previous[index] : undefined
      if (prev && prev.text === item.text && samePlainFields(prev, item)) {
        const nested = hasNestedMessage(item)
        if (!nested && prev.nestedJson === undefined) {
          if (!sameLen) next[index] = prev
          continue
        }
        if (nested && prev.nestedJson !== undefined && nestedOf(item) === prev.nestedJson) {
          if (!sameLen) next[index] = prev
          continue
        }
      }
      ;(changed ??= []).push([index, item])
      next[index] = this.snapMessage(item)
    }
    if (!sameLen) this.messages = next
    return changed || !sameLen ? { count: len, changed: changed ?? [] } : undefined
  }

  private diffActivities(items: Activity[]): ListPatch<Activity> | undefined {
    const previous = this.activities
    const len = items.length
    const prevLen = previous.length
    if (len === 0 && prevLen === 0) return undefined
    let changed: [number, Activity][] | undefined
    const sameLen = len === prevLen
    const next = sameLen ? previous : new Array<ActivityEntry>(len)
    for (let index = 0; index < len; index++) {
      const item = items[index]!
      const prev = index < prevLen ? previous[index] : undefined
      if (prev) {
        if (prev.json === undefined) {
          if (samePlainActivity(prev, item)) {
            if (!sameLen) next[index] = prev
            continue
          }
        } else if (this.stringify(item) === prev.json) {
          if (!sameLen) next[index] = prev
          continue
        }
      }
      ;(changed ??= []).push([index, item])
      next[index] = this.snapActivity(item)
    }
    if (!sameLen) this.activities = next
    return changed || !sameLen ? { count: len, changed: changed ?? [] } : undefined
  }

  // Changed messages that only grew since they were last sent go as appends instead of whole.
  // A message's first change goes whole; after that it's compared with what was sent.
  private appends(messages: Message[], patch: MessagesPatch) {
    for (const index of this.sentMessages.keys())
      if (index >= messages.length) this.sentMessages.delete(index)
    const changed: [number, Message][] = []
    const appended: [number, number, string][] = []
    for (const entry of patch.changed) {
      const [index, message] = entry
      const text = message.text ?? ''
      const sent = this.sentMessages.get(index)
      if (!hasNestedMessage(message)) {
        if (
          sent?.plain &&
          samePlainFields(sent.plain, message) &&
          text.length >= sent.text.length &&
          text.startsWith(sent.text)
        ) {
          appended.push([index, sent.text.length, text.slice(sent.text.length)])
        } else {
          changed.push(entry)
        }
        this.sentMessages.set(index, { plain: this.messages[index]!, text })
      } else {
        const shape = shapeOf(message)
        if (
          sent?.shape === shape &&
          text.length >= sent.text.length &&
          text.startsWith(sent.text)
        ) {
          appended.push([index, sent.text.length, text.slice(sent.text.length)])
        } else {
          changed.push(entry)
        }
        this.sentMessages.set(index, { shape, text })
      }
    }
    patch.changed = changed
    if (appended.length) patch.appended = appended
  }
}

const applyList = <T>(previous: T[], patch: ListPatch<T> | undefined) => {
  if (!patch) return previous
  const next = previous.slice(0, patch.count)
  for (const [index, item] of patch.changed) next[index] = item
  return next
}

// The thread after a patch (unchanged messages and steps stay the same objects), or null when
// it doesn't fit this copy (an append to text of another length): get the thread whole again.
export function applyThreadPatch(base: Thread, patch: ThreadPatch): Thread | null {
  const { messages, activities, ...rest } = base
  const nextMessages = applyList(messages, patch.messages)
  for (const [index, from, text] of patch.messages?.appended ?? []) {
    const message = nextMessages[index]
    if (!message || (message.text ?? '').length !== from) return null
    nextMessages[index] = { ...message, text: (message.text ?? '') + text }
  }
  return {
    ...(patch.rest ?? rest),
    messages: nextMessages,
    activities: applyList(activities, patch.activities),
  } as Thread
}
