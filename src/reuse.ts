import type { Thread } from './types'

// Live updates arrive as fresh JSON, so every message, step, and sidebar thread is a new object
// even when nothing about it changed, and memoized views (MessageView, StepRow, ThreadRow) would
// re-render them all. These helpers keep the previous object for anything whose content is the
// same, so only what really changed (the reply being written, the thread that moved) renders.

// Each kept object's JSON, so it's only serialized once however many updates it survives.
const serialized = new WeakMap<object, string>()
const json = (value: object) => {
  let text = serialized.get(value)
  if (text === undefined) {
    text = JSON.stringify(value)
    serialized.set(value, text)
  }
  return text
}

// Fast structural equality: compares scalar fields directly (zero JSON.stringify for flat
// objects like ThreadSummary, ProjectSummary, and plain Messages, and instant false when any
// scalar field like text or updatedAt differs). Falls back to cached JSON only when all scalar
// fields match and a nested object/array reference differs.
function sameContent(a: object, b: object): boolean {
  if (a === b) return true
  const recA = a as Record<string, unknown>
  const recB = b as Record<string, unknown>
  let countA = 0
  let hasNested = false
  for (const k in recA) {
    const va = recA[k]
    if (va === undefined) continue
    countA++
    const vb = recB[k]
    if (va === vb) continue
    if (typeof va === 'object' && va !== null && typeof vb === 'object' && vb !== null) {
      hasNested = true
      continue
    }
    return false
  }
  let countB = 0
  for (const k in recB) {
    if (recB[k] !== undefined) countB++
  }
  if (countA !== countB) return false
  return hasNested ? json(a) === JSON.stringify(b) : true
}

// The next list, with each item that's unchanged since the previous list (same key, same
// content) replaced by the previous object. Returns the previous list itself when nothing
// changed at all, so even the array keeps its identity. Items are keyed by id, or by key().
export function reuseItems<T extends object>(
  previous: T[] | undefined,
  next: T[],
  key: (item: T) => string = (item) => (item as { id: string }).id,
): T[] {
  if (previous === next) return next
  if (!previous?.length) return next
  const len = next.length
  const prevLen = previous.length
  let byKey: Map<string, T> | undefined
  let same = prevLen === len
  const merged = new Array<T>(len)
  for (let index = 0; index < len; index++) {
    const item = next[index]!
    const atIndex = index < prevLen ? previous[index] : undefined
    if (atIndex === item) {
      merged[index] = atIndex
      continue
    }
    const itemKey = key(item)
    let old: T | undefined
    if (atIndex !== undefined && key(atIndex) === itemKey) {
      old = atIndex
    } else {
      if (!byKey) {
        byKey = new Map<string, T>()
        for (let i = 0; i < prevLen; i++) byKey.set(key(previous[i]!), previous[i]!)
      }
      old = byKey.get(itemKey)
    }
    const kept = old && sameContent(old, item) ? old : item
    if (kept !== atIndex) same = false
    merged[index] = kept
  }
  return same ? previous : merged
}

// The next snapshot of a thread, keeping the previous message and step objects that didn't
// change (only when it's the same thread).
export function reuseThread(previous: Thread | null | undefined, next: Thread): Thread {
  if (!previous || previous === next || previous.id !== next.id) return next
  return {
    ...next,
    messages: reuseItems(previous.messages, next.messages),
    activities: reuseItems(previous.activities, next.activities),
  }
}
