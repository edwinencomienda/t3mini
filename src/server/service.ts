import { mkdir, readFile, realpath, stat } from 'node:fs/promises'
import { setImmediate as yieldToIO } from 'node:timers/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promisify } from 'node:util'
import { z } from 'zod'
import {
  isActive,
  editableMessage,
  type Activity,
  type Bootstrap,
  type GitInfo,
  type MessageMatch,
  type ThreadGlance,
  type PullRequest,
  type Message,
  type Project,
  type ProjectSummary,
  type Provider,
  type ProviderHealth,
  type Thread,
  type ThreadSummary,
} from '../types'
import type { Block, DelegationBlock } from '../blocks'
import { newStatusBlock, stopRunningCards, updateStatusCard } from './status-cards'
import {
  ProjectStore,
  ThreadStore,
  defaultStorePath,
  projectStorePath,
  UiStore,
  uiStorePath,
} from './store'
import { UploadError, Uploads, attachmentSchema, isImageId } from './uploads'
import { BrowserStats } from './browser-stats'
import { describeThread, projectLabel, threadIdFrom } from './shared-thread'
import { ToolError, type DelegateControl, type ThreadControl } from './tools/types'
import {
  agentLabel,
  changedBetween,
  folderState,
  ownChanges,
  delegationBrief,
  delegationCard,
  delegationResult,
  findDelegationCard,
  lastReply,
  maxRunningDelegates,
  replaceDelegationCard,
} from './delegations'
import { parseDiff, type DiffFile, type DiffResult } from '../diff'
import { openInVSCode, vscodeAvailable } from './editor'
import { githubBranchUrl, githubPullUrl, githubRepoUrl, pullRequestFor } from './github'
import { commonWords, extractKeyterms } from './keyterms'
import { titleWriter, type TitleWriter } from './titles'

// No AI titles unless a writer is given (the app's real service gets one; tests don't).
const noTitles: TitleWriter = {
  claudeSession: async () => undefined,
  claude: async () => undefined,
  codex: async () => undefined,
  nameCodexThread: async () => {},
}
import { BrowserManager } from './browser'
import { TabRegistry } from './tabs'
import { uiChange } from './ui-settings'
import { ProjectIcons } from './project-icons'
import { ProcessManager } from './processes'
import { chatsRoot, createChatFolder, ensureChatsRoot, removeChatFolder } from './chats'
import {
  createWorktree,
  isWorktreeError,
  removeWorktree,
  repoRoot,
  worktreeChanges,
  worktreeFolder,
  worktreeProgress,
} from './worktrees'
import { runCodex } from './providers/codex'
import { runClaude } from './providers/claude'
import { providerExecutable } from './cli-updates'
import { conversationRecap, handoffRecap, switchAgent } from './handoff'
import { resumeNote, shouldResume, takePlannedRestart } from './restart-resume'
import {
  rewindRefused,
  type PromptImage,
  type ProviderContext,
  type Runner,
  type Steer,
} from './providers/types'
import { defaultPermission } from '../agent-settings'
import { loadLibraries, pageDocument, previewTokens, themeCss } from '../html-page'
import { replaceHtmlBlock } from './html-pages'
import { AwayPush, pushIn, watchThreads } from './push'
import { atMac } from './presence'
import { saveSecret } from './secret-file'
import { activitiesIn, watchActivities } from './live-activities'
import { getHubWatch, parseHubId, type HubWatch } from './hub-watch'
import { getMachines } from './machines'
import { settingsSchema } from './provider-settings'
import { cachedModels, checkEffort, getModels, validateEffort, warmModels } from './models'

export class HttpError extends Error {
  readonly name = 'HttpError'
  constructor(
    public status: number,
    message: string,
  ) {
    super(message)
  }
}
const createSchema = z.object({
  provider: z.enum(['codex', 'claude']),
  // The project folder, or noProject for a thread without one (a chat, see chats.ts).
  cwd: z.string().trim().default(''),
  noProject: z.boolean().default(false),
  model: settingsSchema.shape.model.default(''),
  effort: settingsSchema.shape.effort.default(''),
  serviceTier: settingsSchema.shape.serviceTier,
  permissionMode: settingsSchema.shape.permissionMode.optional(),
})
const projectSchema = z.object({ path: z.string().trim().min(1).max(4096) })
const projectNameSchema = projectSchema.extend({ name: z.string().trim().max(80) })
// Adding a project can create its folder first (Add project → Create it and add).
const addProjectSchema = projectSchema.extend({ create: z.boolean().optional() })
const projectAvatarSchema = projectSchema.extend({
  avatar: z.enum(['auto', 'letter', 'image']),
  image: z.string().max(100).optional(),
})
const promptSchema = z
  .object({
    text: z.string().trim().max(100_000),
    attachments: z.array(attachmentSchema).max(10).default([]),
  })
  .refine(
    (prompt) => prompt.text || prompt.attachments.length,
    'Write a message or attach an image.',
  )
const exec = promisify(execFile)
// Caps for the Changes panel.
const maxDiffFiles = 200
const maxDiffLines = 3000
const desc = (a: string, b: string) => (a < b ? 1 : a > b ? -1 : 0)

type ThreadMeta = {
  len: number
  createdAt: string
  lastUserIdx: number
  lastUserRef?: Message
  lastUserCreatedAt: string
  previewIdx: number
  previewRef?: Message
  previewText?: string
  previewQueued?: boolean
  previewUnsent?: boolean
  previewReport?: unknown
  lastMessageAt: string
  preview?: string
}
const threadMetaCache = new WeakMap<Thread, ThreadMeta>()
function threadMeta(thread: Thread): ThreadMeta {
  const msgs = thread.messages
  const len = msgs.length
  const cached = threadMetaCache.get(thread)
  if (cached && cached.createdAt === thread.createdAt && len >= cached.len) {
    let valid = true
    if (cached.lastUserIdx >= 0) {
      const m = msgs[cached.lastUserIdx]
      if (
        !m ||
        m !== cached.lastUserRef ||
        m.role !== 'user' ||
        m.createdAt !== cached.lastUserCreatedAt
      )
        valid = false
    }
    if (valid && cached.previewIdx >= 0) {
      const m = msgs[cached.previewIdx]
      if (
        !m ||
        m !== cached.previewRef ||
        m.role !== 'user' ||
        m.text !== cached.previewText ||
        m.queued !== cached.previewQueued ||
        m.unsent !== cached.previewUnsent ||
        m.report !== cached.previewReport
      )
        valid = false
    }
    if (valid) {
      // Only check messages appended since last check (usually 0 or 1 assistant message).
      for (let i = cached.len; i < len; i++) {
        if (msgs[i]!.role === 'user') {
          valid = false
          break
        }
      }
    }
    if (valid) {
      cached.len = len
      return cached
    }
  }
  let lastUserIdx = -1
  let lastUserRef: Message | undefined
  let lastMessageAt = thread.createdAt
  let previewIdx = -1
  let previewRef: Message | undefined
  let preview: string | undefined
  for (let index = len - 1; index >= 0; index--) {
    const message = msgs[index]!
    if (message.role !== 'user') continue
    if (lastUserIdx < 0) {
      lastUserIdx = index
      lastUserRef = message
      lastMessageAt = message.createdAt
    }
    if (previewIdx < 0 && !message.report && !message.queued && !message.unsent) {
      const text = message.text?.replace(/\s+/g, ' ').trim()
      if (text) {
        previewIdx = index
        previewRef = message
        preview = text.length > 160 ? `${text.slice(0, 159).trimEnd()}…` : text
        break
      }
    }
  }
  const meta: ThreadMeta = {
    len,
    createdAt: thread.createdAt,
    lastUserIdx,
    lastUserRef,
    lastUserCreatedAt: lastMessageAt,
    previewIdx,
    previewRef,
    previewText: previewRef?.text,
    previewQueued: previewRef?.queued,
    previewUnsent: previewRef?.unsent,
    previewReport: previewRef?.report,
    lastMessageAt,
    preview,
  }
  threadMetaCache.set(thread, meta)
  return meta
}
function lastMessageAt(thread: Thread) {
  return threadMeta(thread).lastMessageAt
}
function threadPreview(thread: Thread) {
  return threadMeta(thread).preview
}
// Compact per-thread ASCII n-gram Bloom filter for fast conversation search: 512 bytes (4096 bits)
// for 3-grams and 64 bytes (512 bits) for 2-grams (~576 bytes per thread, zero false negatives for
// ASCII queries, skips ~99% of non-matching threads before running the regex).
type SearchFilter = {
  trigrams: Uint32Array
  bigrams: Uint32Array
  msgCount: number
  lastRef?: Message
  lastLen: number
}
const searchFilterCache = new WeakMap<Thread, SearchFilter>()
function indexTextIntoFilter(filter: SearchFilter, text: string) {
  const len = text.length
  if (len < 2) return
  const { bigrams, trigrams } = filter
  let c0 = 0
  let c1 = 0
  for (let i = 0; i < len; i++) {
    let c = text.charCodeAt(i)
    if (c >= 65 && c <= 90) c |= 32
    if (i > 0) {
      const h2 = ((c1 * 31) ^ c) & 511
      bigrams[h2 >>> 5]! |= 1 << (h2 & 31)
      if (i > 1) {
        const h3 = Math.imul((c0 << 14) ^ (c1 << 7) ^ c, 2654435761) >>> 20
        trigrams[h3 >>> 5]! |= 1 << (h3 & 31)
      }
    }
    c0 = c1
    c1 = c
  }
}
function currentFilter(thread: Thread) {
  const filter = searchFilterCache.get(thread)
  if (!filter || filter.msgCount !== thread.messages.length) return
  const last = thread.messages.at(-1)
  if (filter.lastRef === last && filter.lastLen === (last?.text.length ?? 0)) return filter
}

function buildSearchFilter(thread: Thread) {
  const messages = thread.messages
  const last = messages.at(-1)
  // Reuse the completed prefix when a new turn was appended. Edits can remove it.
  const prior = searchFilterCache.get(thread)
  const prefix =
    prior?.lastRef &&
    messages[prior.msgCount - 1] === prior.lastRef &&
    prior.lastRef.text.length === prior.lastLen
      ? prior
      : undefined
  const filter: SearchFilter = {
    trigrams: prefix?.trigrams ?? new Uint32Array(128),
    bigrams: prefix?.bigrams ?? new Uint32Array(16),
    msgCount: messages.length,
    lastRef: last,
    lastLen: last?.text.length ?? 0,
  }
  for (let i = prefix?.msgCount ?? 0; i < messages.length; i++)
    indexTextIntoFilter(filter, messages[i]!.text)
  searchFilterCache.set(thread, filter)
}
function compileQueryBits(
  lower: string,
): { isBigram: boolean; words: Int32Array; masks: Int32Array } | null {
  const len = lower.length
  for (let i = 0; i < len; i++) if (lower.charCodeAt(i) >= 128) return null
  if (len === 2) {
    const h2 = ((lower.charCodeAt(0) * 31) ^ lower.charCodeAt(1)) & 511
    return { isBigram: true, words: Int32Array.of(h2 >>> 5), masks: Int32Array.of(1 << (h2 & 31)) }
  }
  // Merge bits sharing the same 32-bit word so matching checks at most a few words.
  const byWord = new Map<number, number>()
  for (let i = 2; i < len; i++) {
    const h3 =
      Math.imul(
        (lower.charCodeAt(i - 2) << 14) ^ (lower.charCodeAt(i - 1) << 7) ^ lower.charCodeAt(i),
        2654435761,
      ) >>> 20
    const word = h3 >>> 5
    byWord.set(word, (byWord.get(word) ?? 0) | (1 << (h3 & 31)))
  }
  const words = new Int32Array(byWord.size)
  const masks = new Int32Array(byWord.size)
  let idx = 0
  for (const [w, m] of byWord) {
    words[idx] = w
    masks[idx] = m
    idx++
  }
  return { isBigram: false, words, masks }
}
function filterMayMatch(
  filter: SearchFilter,
  query: { isBigram: boolean; words: Int32Array; masks: Int32Array },
): boolean {
  const arr = query.isBigram ? filter.bigrams : filter.trigrams
  const { words, masks } = query
  for (let i = 0; i < words.length; i++) {
    const mask = masks[i]!
    if ((arr[words[i]!]! & mask) !== mask) return false
  }
  return true
}
const sameSummaryExceptUpdatedAt = (a: ThreadSummary, b: ThreadSummary) =>
  a.id === b.id &&
  a.title === b.title &&
  a.provider === b.provider &&
  a.cwd === b.cwd &&
  a.status === b.status &&
  a.lastMessageAt === b.lastMessageAt &&
  a.preview === b.preview &&
  a.unread === b.unread &&
  a.worktreeBranch === b.worktreeBranch &&
  a.parentId === b.parentId &&
  a.chat === b.chat &&
  a.waitingFor === b.waitingFor
const sameProjectSummary = (a: ProjectSummary, b: ProjectSummary) =>
  a.path === b.path &&
  a.name === b.name &&
  a.lastActiveAt === b.lastActiveAt &&
  a.addedAt === b.addedAt &&
  a.threadCount === b.threadCount &&
  a.icon === b.icon &&
  a.avatar === b.avatar &&
  a.image === b.image &&
  a.chats === b.chats
const summary = (thread: Thread): ThreadSummary => {
  const meta = threadMeta(thread)
  return {
    id: thread.id,
    title: thread.title,
    provider: thread.provider,
    cwd: thread.cwd,
    status: thread.status,
    updatedAt: thread.updatedAt,
    lastMessageAt: meta.lastMessageAt,
    preview: meta.preview,
    ...(thread.unread ? { unread: true } : {}),
    ...(thread.worktree ? { worktreeBranch: thread.worktree.branch } : {}),
    ...(thread.parentId ? { parentId: thread.parentId } : {}),
    ...(thread.chat ? { chat: true } : {}),
    ...(thread.status === 'waiting'
      ? {
          waitingFor: thread.approvals.some((item) => item.secret)
            ? ('secret' as const)
            : thread.approvals.some((item) => item.questions?.length)
              ? ('question' as const)
              : ('approval' as const),
        }
      : {}),
  }
}
// Orchestration limits: helpers running at once per lead, and turns a lead may start on its own
// from helper reports before you write again (so reports and replies can't loop forever).
const maxRunningHelpers = 5
const maxAutoTurns = 10
// The first message a helper gets: who it works for and that its answer goes back there.
const helperBrief = (lead: Thread, task: string) =>
  `[Task from the lead thread "${lead.title}". Your final answer is sent back to it automatically, ` +
  'so end with a short summary: what you did, what changed (branch, files), and anything left.]' +
  `\n\n${task}`
const agentName = (provider: Provider) => (provider === 'claude' ? 'Claude' : 'Codex')
// Where a thread works: its worktree when it has one, otherwise the project folder.
// A sub-agent works in its lead's folder (workIn), never one of its own.
export const workdir = (thread: Thread) =>
  thread.workIn ??
  (thread.worktree ? worktreeFolder(thread.worktree) : (thread.chatFolder ?? thread.cwd))
// What a thread's tools may do with processes: only its own project's, started inside the folder
// it works in (its worktree, for a worktree thread).
function projectProcesses(manager: ProcessManager, thread: Thread) {
  const own = (id: string) => {
    const info = manager.get(id)
    if (!info || info.project !== thread.cwd) throw new ToolError(`No process with id ${id}.`)
    return info
  }
  return {
    list: () => manager.list(thread.cwd),
    start: async (input: { name: string; command: string; cwd?: string }) => {
      const home = workdir(thread)
      const folder = input.cwd ? resolve(home, input.cwd) : home
      const inside = relative(home, folder)
      if (inside.startsWith('..') || isAbsolute(inside))
        throw new ToolError('Processes can only start inside the project folder.')
      // Said plainly: a missing folder otherwise surfaces as "spawn /bin/zsh ENOENT".
      const isFolder = await stat(folder)
        .then((info) => info.isDirectory())
        .catch(() => false)
      if (!isFolder)
        throw new ToolError(
          `Folder not found: ${input.cwd} (cwd is relative to the project folder, ${home}). ` +
            'Leave cwd out to run in the project folder.',
        )
      try {
        return manager.start({ ...input, cwd: folder, project: thread.cwd, threadId: thread.id })
      } catch (error) {
        throw new ToolError(error instanceof Error ? error.message : 'Could not start the process.')
      }
    },
    logs: (id: string, lines?: number) => {
      own(id)
      return manager.logs(id, lines) ?? ''
    },
    stop: async (id: string) => manager.stop(own(id).id),
    restart: async (id: string) => manager.restart(own(id).id),
  }
}
// A new project folder (with any missing parents), only inside the home folder, so a mistyped
// path can't scatter folders across the system (from this Mac, a paired device, or another
// t3 mini using this one as a machine).
async function createFolder(input: string) {
  const home = homedir()
  const expanded =
    input === '~' ? home : input.startsWith('~/') ? join(home, input.slice(2)) : input
  if (!isAbsolute(expanded))
    throw new HttpError(400, 'Use an absolute project folder path, or start with ~/ .')
  const target = resolve(expanded)
  if (target !== home && !target.startsWith(home + sep))
    throw new HttpError(400, 'New folders can only be created inside your home folder (~/…).')
  try {
    await mkdir(target, { recursive: true, mode: 0o755 })
  } catch {
    throw new HttpError(400, 'Could not create that folder.')
  }
}
// Expands ~, requires an absolute path, and resolves symlinks to the real directory.
async function resolveFolder(input: string) {
  const expanded =
    input === '~' ? homedir() : input.startsWith('~/') ? join(homedir(), input.slice(2)) : input
  if (!isAbsolute(expanded))
    throw new HttpError(400, 'Use an absolute project folder path, or start with ~/ .')
  try {
    const path = await realpath(expanded)
    if (!(await stat(path)).isDirectory()) throw new Error()
    return path
  } catch {
    throw new HttpError(400, 'That project folder does not exist on this machine.')
  }
}
type Run = {
  controller: AbortController
  // Pending approvals and questions: resolved with yes/no, or a question's answers.
  approvals: Map<string, (answer: boolean | Record<string, string>) => void>
  done: Promise<void>
  // Set by the provider once the live run can take more messages.
  steer?: Steer
  // Messages sent mid-turn that the provider couldn't take; they run next.
  queued: { messageId: string; text: string; images: PromptImage[] }[]
  // The message that started this turn (not a batch of queued ones), which gets a checkpoint.
  messageId?: string
}

export class AgentService {
  private runs = new Map<string, Run>()
  private settingsUpdates = new Set<string>()
  // delegate_task calls waiting for their sub-agent's run to end, by sub-agent.
  private delegateWaits = new Map<string, () => void>()
  // Each running sub-agent's folder as it was when it started (see folderState).
  private delegateBaselines = new Map<string, Promise<Map<string, string> | null>>()
  private listeners = new Set<() => void>()
  // Stopped runs still exiting, by thread (see stop and windDown).
  private winding = new Map<string, Promise<void>>()
  private timer?: NodeJS.Timeout
  private persistenceError?: string
  readonly icons: ProjectIcons
  // Open tabs everywhere, to pick the one that notifies (see tabs.ts).
  readonly tabs = new TabRegistry(() => this.notify(false))
  // Other machines' threads, followed by this server (hub-watch.ts); set by getService().
  hub?: HubWatch
  // View settings shared by every browser (Group by…).
  readonly ui: UiStore
  // How often agents check UI changes in the browser (Settings → Agents).
  readonly browserStats: BrowserStats
  // Cached sidebar list & shape version: a streaming reply only changes updatedAt, leaving
  // listShapeVersion unchanged so ListPacer skips serializing the list without running a regex.
  private listMemo?: { version: number; items: ThreadSummary[] }
  private prevList: ThreadSummary[] = []
  private prevListById = new Map<string, ThreadSummary>()
  private prevListOrder: Thread[] = []
  listShapeVersion = 0
  // Cached projects list: keeps the same array reference while nothing changed, so live updates
  // skip serializing it by reference equality.
  private projectsMemo?: { version: number; items: ProjectSummary[] }
  private prevProjects: ProjectSummary[] = []
  private projectsEpoch = 0
  private lastProjectsEpoch = -1
  private lastProjectsShape = -1
  // Cached threads ordered newest-first (by lastMessageAt) for searchMessages early exit.
  private orderedMemo?: { count: number; threads: Thread[] }
  // Per-thread revision counters for WebSocket subscribe cache validation (O(1) unchanged check).
  private revCounter = 0
  private globalRev = 0
  private threadRevs = new Map<string, number>()
  // Cached provider CLI / VS Code availability for /api/bootstrap (30s TTL, keyed by paths).
  private envCache?: {
    key: string
    at: number
    data: { codex: ProviderHealth; claude: ProviderHealth; vscode: boolean }
  }
  private envPending?: {
    key: string
    promise: Promise<{ codex: ProviderHealth; claude: ProviderHealth; vscode: boolean }>
  }
  constructor(
    readonly store: ThreadStore,
    private runners: Record<Provider, Runner> = { codex: runCodex, claude: runClaude },
    readonly projectStore = new ProjectStore(projectStorePath(store.path)),
    readonly uploads = new Uploads(join(dirname(store.path), 'attachments')),
    readonly processes = new ProcessManager(),
    // Writes AI titles. Off unless given (tests never call a model); the app passes the real one.
    readonly titles: TitleWriter = noTitles,
    // The agents' browser sessions (browser_* tools); nothing starts until a tool uses it.
    readonly browsers = new BrowserManager(),
  ) {
    this.ui = new UiStore(uiStorePath(store.path))
    // Settings → Agents → Open public websites.
    this.browsers.allowPublic = () => this.ui.settings.browserPublic === true
    this.browserStats = new BrowserStats(join(dirname(store.path), 'browser-stats.json'))
    // Project icons for the sidebar avatars, looked up in the background.
    this.icons = new ProjectIcons(() => {
      this.projectsEpoch++
      this.notify(false)
    })
    // Process status changes (started, URL found, exited) go out with the live updates.
    processes.subscribe(() => this.notify(false))
    // An agent's browser opening, moving to another page, or closing shows in its chip.
    browsers.subscribe(() => this.notify(false))
  }
  async upload(input: unknown) {
    try {
      return await this.uploads.save(input)
    } catch (error) {
      if (error instanceof UploadError) throw new HttpError(400, error.message)
      throw error
    }
  }
  // The sidebar's threads: sub-agents aren't listed (they show as cards in their lead), but a
  // lead whose sub-agent waits for you shows as waiting.
  // A lead with sub-agents at work shows as working (so restarts and the installer wait for
  // them too).
  list() {
    if (this.listMemo && this.listMemo.version === this.version) return this.listMemo.items
    let waiting: Map<string, ThreadSummary['waitingFor']> | undefined
    let working: Set<string> | undefined
    let nonDelegateCount = 0
    for (const thread of this.store.threads.values()) {
      if (!thread.delegateOf) {
        nonDelegateCount++
        continue
      }
      if (isActive(thread.status) || this.runs.has(thread.id))
        (working ??= new Set()).add(thread.delegateOf)
      if (thread.status === 'waiting')
        (waiting ??= new Map()).set(
          thread.delegateOf,
          thread.approvals.some((item) => item.questions?.length) ? 'question' : 'approval',
        )
    }
    const prev = this.prevList
    const prevOrder = this.prevListOrder
    // Fast path: when no thread was added/removed and there are no active delegates, check each
    // thread in the previous sorted order without allocating summaries, sorting, or rebuilding Map.
    if (nonDelegateCount === prevOrder.length && prevOrder.length > 0 && !working && !waiting) {
      let sameOrder = true
      let identical = true
      let shapeChanged = false
      let items: ThreadSummary[] | undefined
      for (let i = 0; i < prevOrder.length; i++) {
        const thread = prevOrder[i]!
        const old = prev[i]!
        if (this.store.threads.get(old.id) !== thread || thread.delegateOf) {
          sameOrder = false
          break
        }
        const meta = threadMeta(thread)
        if (meta.lastMessageAt !== old.lastMessageAt) {
          sameOrder = false
          break
        }
        const waitFor =
          thread.status === 'waiting'
            ? thread.approvals.some((item) => item.secret)
              ? ('secret' as const)
              : thread.approvals.some((item) => item.questions?.length)
                ? ('question' as const)
                : ('approval' as const)
            : undefined
        const sameShape =
          thread.title === old.title &&
          thread.provider === old.provider &&
          thread.cwd === old.cwd &&
          thread.status === old.status &&
          meta.preview === old.preview &&
          Boolean(thread.unread) === Boolean(old.unread) &&
          thread.worktree?.branch === old.worktreeBranch &&
          thread.parentId === old.parentId &&
          Boolean(thread.chat) === Boolean(old.chat) &&
          waitFor === old.waitingFor
        if (sameShape && thread.updatedAt === old.updatedAt) continue
        identical = false
        if (!sameShape) shapeChanged = true
        if (!items) items = prev.slice()
        const fresh = summary(thread)
        items[i] = fresh
        this.prevListById.set(fresh.id, fresh)
      }
      if (sameOrder) {
        if (shapeChanged) this.listShapeVersion++
        const result = identical ? prev : items!
        if (!identical) this.prevList = result
        this.listMemo = { version: this.version, items: result }
        return result
      }
    }
    const ordered: Thread[] = []
    const items: ThreadSummary[] = []
    for (const thread of this.store.threads.values()) {
      if (thread.delegateOf) continue
      ordered.push(thread)
      let item = summary(thread)
      if (working?.has(thread.id) && !isActive(item.status)) item = { ...item, status: 'working' }
      const delegated = waiting?.get(thread.id)
      if (delegated && !item.waitingFor)
        item = { ...item, status: 'waiting', waitingFor: delegated }
      const old = this.prevListById.get(item.id)
      if (old && old.updatedAt === item.updatedAt && sameSummaryExceptUpdatedAt(old, item))
        items.push(old)
      else items.push(item)
    }
    const paired = items.map((item, index) => ({ item, thread: ordered[index]! }))
    paired.sort((a, b) => desc(a.item.lastMessageAt, b.item.lastMessageAt))
    const sortedItems = paired.map((entry) => entry.item)
    const sortedOrder = paired.map((entry) => entry.thread)
    let identical = sortedItems.length === prev.length
    let shapeChanged = !identical
    if (identical) {
      for (let i = 0; i < sortedItems.length; i++) {
        const a = sortedItems[i]!
        const b = prev[i]!
        if (a === b) continue
        identical = false
        if (!sameSummaryExceptUpdatedAt(a, b)) {
          shapeChanged = true
          break
        }
      }
    }
    if (shapeChanged) this.listShapeVersion++
    const result = identical ? prev : sortedItems
    this.prevListOrder = sortedOrder
    if (!identical) {
      this.prevList = result
      this.prevListById = new Map(result.map((item) => [item.id, item]))
    }
    this.listMemo = { version: this.version, items: result }
    return result
  }
  private listed() {
    return [...this.store.threads.values()].filter((thread) => !thread.delegateOf)
  }
  // Every thread with an agent at work, sub-agents included (restarts and agent updates wait
  // for these).
  busy(provider?: Provider) {
    for (const thread of this.store.threads.values()) {
      if (
        (isActive(thread.status) || this.runs.has(thread.id)) &&
        (!provider || thread.provider === provider)
      )
        return true
    }
    return false
  }
  // Saved projects plus any folder that has threads, ordered by your most recent message
  // (or when the project was added), not by agent activity.
  projects(): ProjectSummary[] {
    if (this.projectsMemo && this.projectsMemo.version === this.version)
      return this.projectsMemo.items
    // Fast path: if list() was already checked at this version and neither the thread list's
    // shape (cwd, lastMessageAt, count, chat) nor projectStore/icons changed, projects can't have
    // changed either.
    if (
      this.listMemo &&
      this.listMemo.version === this.version &&
      this.lastProjectsEpoch === this.projectsEpoch &&
      this.lastProjectsShape === this.listShapeVersion
    ) {
      this.projectsMemo = { version: this.version, items: this.prevProjects }
      return this.prevProjects
    }
    const projects = new Map<string, ProjectSummary>()
    for (const project of this.projectStore.projects.values())
      projects.set(project.path, {
        path: project.path,
        ...(project.name ? { name: project.name } : {}),
        lastActiveAt:
          project.lastActiveAt && project.lastActiveAt > project.addedAt
            ? project.lastActiveAt
            : project.addedAt,
        addedAt: project.addedAt,
        threadCount: 0,
        ...(project.avatar ? { avatar: project.avatar } : {}),
        ...(project.image ? { image: project.image } : {}),
      })
    for (const thread of this.store.threads.values()) {
      if (thread.delegateOf) continue
      const sentAt = lastMessageAt(thread)
      let project = projects.get(thread.cwd)
      if (!project) {
        project = {
          path: thread.cwd,
          lastActiveAt: sentAt,
          addedAt: thread.createdAt,
          threadCount: 0,
        }
        projects.set(thread.cwd, project)
      }
      project.threadCount++
      if (sentAt > project.lastActiveAt) project.lastActiveAt = sentAt
      // A folder without a saved project counts from its first thread.
      if (!this.projectStore.projects.has(thread.cwd) && thread.createdAt < project.addedAt)
        project.addedAt = thread.createdAt
      // The chats folder shows as "No project".
      if (thread.chat) Object.assign(project, { chats: true, name: 'No project' })
    }
    for (const project of projects.values()) if (this.icons.known(project.path)) project.icon = true
    const items = [...projects.values()].sort((a, b) => desc(a.lastActiveAt, b.lastActiveAt))
    const prev = this.prevProjects
    let identical = items.length === prev.length
    if (identical) {
      for (let i = 0; i < items.length; i++) {
        if (!sameProjectSummary(items[i]!, prev[i]!)) {
          identical = false
          break
        }
      }
    }
    const result = identical ? prev : items
    if (!identical) this.prevProjects = result
    this.lastProjectsEpoch = this.projectsEpoch
    this.lastProjectsShape = this.listShapeVersion
    this.projectsMemo = { version: this.version, items: result }
    return result
  }
  // A saved project keeps its place in the sidebar after its threads are deleted: it remembers
  // the deleted thread's latest message as its own last activity. Best effort.
  private async keepProjectPlace(thread: Thread) {
    const project = this.projectStore.projects.get(thread.cwd)
    const sentAt = lastMessageAt(thread)
    if (!project || sentAt <= (project.lastActiveAt ?? project.addedAt)) return
    project.lastActiveAt = sentAt
    this.projectsEpoch++
    try {
      await this.projectStore.save()
    } catch {
      // Kept in memory until the next save; only the order is at stake.
    }
  }
  // You've seen a thread (opened it in any browser): it's no longer unread anywhere.
  async markRead(id: string) {
    const thread = this.get(id)
    if (!thread.unread) return { ok: true }
    delete thread.unread
    this.changed(thread.id)
    return { ok: true }
  }
  // Changes shared view settings (see ui-settings.ts); every open window gets them with the
  // next live update. The music's position is saved often, so on its own it isn't broadcast:
  // a window reads it when it starts the music.
  async updateUi(input: unknown) {
    const change = uiChange.parse(input)
    const previous = this.ui.settings
    this.ui.settings = Object.assign({ ...previous }, change)
    try {
      await this.ui.save()
    } catch {
      this.ui.settings = previous
      throw new HttpError(500, 'Could not save the setting.')
    }
    if (Object.keys(change).some((key) => key !== 'musicPosition')) this.notify(false)
    return this.ui.settings
  }
  async addProject(input: unknown) {
    return (await this.addProjectAt(addProjectSchema.parse(input))).project
  }
  // check (agents' add_project) runs on the real folder before anything is saved.
  private async addProjectAt(input: {
    path: string
    create?: boolean
    check?: (path: string) => void
  }) {
    const { path: requested, create, check } = input
    if (create) await createFolder(requested)
    const path = await resolveFolder(requested)
    check?.(path)
    const added = !this.projectStore.projects.has(path)
    if (added) {
      this.projectStore.projects.set(path, { path, addedAt: new Date().toISOString() })
      this.projectsEpoch++
      try {
        await this.projectStore.save()
      } catch {
        this.projectStore.projects.delete(path)
        this.projectsEpoch++
        throw new HttpError(500, 'Could not save the project.')
      }
      this.notify(false)
    }
    return { project: this.projects().find((project) => project.path === path)!, added }
  }
  glance(id: string): ThreadGlance {
    const thread = this.get(id)
    const shorten = (text: string | undefined, length: number) => {
      const value = text?.replace(/\s+/g, ' ').trim()
      if (!value) return undefined
      return value.length > length ? `${value.slice(0, length - 1).trimEnd()}…` : value
    }
    let messageCount = 0
    let user: Message | undefined
    let reply: Message | undefined
    for (let i = thread.messages.length - 1; i >= 0; i--) {
      const message = thread.messages[i]!
      if (message.queued || message.unsent) continue
      messageCount++
      if (message.role === 'user' && !message.report) user ??= message
      if (message.role === 'assistant') reply ??= message
    }
    const lastMessage = shorten(user?.text, 160)
    const lastReply = shorten(reply?.text, 220)
    const waitingOn = thread.status === 'waiting' ? thread.approvals[0]?.title : undefined
    return {
      id: thread.id,
      title: thread.title,
      provider: thread.provider,
      cwd: thread.cwd,
      model: thread.model,
      effort: thread.effort,
      permissionMode: thread.permissionMode,
      ...(thread.serviceTier ? { serviceTier: thread.serviceTier } : {}),
      status: thread.status,
      createdAt: thread.createdAt,
      updatedAt: thread.updatedAt,
      ...(thread.error ? { error: shorten(thread.error, 160) } : {}),
      messageCount,
      ...(lastMessage ? { lastMessage } : {}),
      ...(lastReply ? { lastReply } : {}),
      ...(waitingOn ? { waitingOn: shorten(waitingOn, 120) } : {}),
    }
  }
  // Direct scans are cheaper than building filters on the first keystroke. Warm only
  // threads we actually visited, yielding between batches so other requests can run.
  private pendingFilters = new Set<Thread>()
  private warmingFilters?: Promise<void>
  private async warmSearchFilters() {
    await yieldToIO()
    let deadline = performance.now() + 2
    for (const thread of this.pendingFilters) {
      this.pendingFilters.delete(thread)
      if (this.store.threads.get(thread.id) === thread && !isActive(thread.status))
        buildSearchFilter(thread)
      if (performance.now() >= deadline) {
        await yieldToIO()
        deadline = performance.now() + 2
      }
    }
    this.warmingFilters = undefined
  }

  // Threads whose messages mention the query (case-insensitive), newest first, one match per
  // thread (its latest mention), with a short excerpt around it. For the command palette's "In
  // messages" results and the sidebar's search (which asks for more with `limit`).
  // Kept fast and light: threads are scanned newest-first so common queries stop at `limit`,
  // a compact 576-byte per-thread ASCII n-gram Bloom filter skips ~99% of non-matching threads
  // before running the native case-insensitive regex, and while you type a longer query only
  // rescans the threads the shorter one matched (unless truncated or something changed).
  private orderedThreads(): Thread[] {
    const memo = this.orderedMemo
    if (memo && memo.count === this.store.threads.size) {
      // Verify the cached newest-first order is still valid in O(n) (avoids O(n log n) re-sort
      // on every version bump when no thread's lastMessageAt order changed).
      const list = memo.threads
      let ordered = true
      let prevAt = list.length ? lastMessageAt(list[0]!) : ''
      if (list.length && this.store.threads.get(list[0]!.id) !== list[0]) ordered = false
      for (let i = 1; ordered && i < list.length; i++) {
        const thread = list[i]!
        if (this.store.threads.get(thread.id) !== thread) {
          ordered = false
          break
        }
        const at = lastMessageAt(thread)
        if (at > prevAt) {
          ordered = false
          break
        }
        prevAt = at
      }
      if (ordered) return list
    }
    const threads = [...this.store.threads.values()].sort((a, b) =>
      desc(lastMessageAt(a), lastMessageAt(b)),
    )
    this.orderedMemo = { count: this.store.threads.size, threads }
    return threads
  }
  searchMessages(input: unknown, limitInput?: unknown): MessageMatch[] {
    const query = z.string().trim().min(2).max(200).parse(input)
    const limit = z.coerce
      .number()
      .int()
      .min(1)
      .max(500)
      .catch(20)
      .parse(limitInput ?? 20)
    const lower = query.toLowerCase()
    const last = this.lastSearch
    const narrowing = Boolean(
      last && !last.truncated && last.version === this.version && lower.includes(last.query),
    )
    const candidates = narrowing
      ? last!.ids.flatMap((id) => this.store.threads.get(id) ?? [])
      : this.orderedThreads()
    const queryBits = compileQueryBits(lower)
    const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
    const found: { thread: Thread; message: Message; at: number }[] = []
    let truncated = false
    for (let i = 0; i < candidates.length; i++) {
      const thread = candidates[i]!
      if (queryBits && !isActive(thread.status)) {
        const filter = currentFilter(thread)
        if (!filter) this.pendingFilters.add(thread)
        else if (!filterMayMatch(filter, queryBits)) continue
      }
      const msgs = thread.messages
      for (let index = msgs.length - 1; index >= 0; index--) {
        const message = msgs[index]!
        const at = message.text.search(pattern)
        if (at < 0) continue
        found.push({ thread, message, at })
        break
      }
      if (found.length >= limit) {
        if (i + 1 < candidates.length) truncated = true
        break
      }
    }
    if (this.pendingFilters.size) this.warmingFilters ??= this.warmSearchFilters()
    this.lastSearch = {
      query: lower,
      version: this.version,
      truncated,
      ids: found.map((item) => item.thread.id),
    }
    return found.map(({ thread, message, at }) => {
      const { text } = message
      const start = Math.max(0, at - 60)
      const end = Math.min(text.length, at + query.length + 80)
      const excerpt = text.slice(start, end).replace(/\s+/g, ' ')
      return {
        threadId: thread.id,
        messageId: message.id,
        title: thread.title,
        cwd: thread.cwd,
        role: message.role,
        snippet: `${start ? '…' : ''}${excerpt}${end < text.length ? '…' : ''}`,
      }
    })
  }
  // The last search's matching threads (in newest-first order), so typing more letters narrows
  // instead of rescanning.
  private lastSearch:
    { query: string; version: number; truncated: boolean; ids: string[] } | undefined
  // Changes the name shown for a project; an empty name goes back to the folder name. Only the
  // label changes: the folder, its path, and its threads stay as they are.
  async renameProject(input: unknown) {
    const { path, name } = projectNameSchema.parse(input)
    return this.updateProject(path, 'Could not rename the project.', (project) => {
      if (name) project.name = name
      else delete project.name
    })
  }
  // Project settings → Avatar: automatic (its own icon, else its letter), its letter, or an
  // image you uploaded (an existing upload, checked by its id; uploads are PNG, JPEG, GIF, or
  // WebP checked from their bytes, never SVG).
  async setProjectAvatar(input: unknown) {
    const { path, avatar, image } = projectAvatarSchema.parse(input)
    if (avatar === 'image') {
      if (!isImageId(image)) throw new HttpError(400, 'Choose an image first.')
      try {
        if (!(await stat(this.uploads.imagePath(image))).isFile()) throw new Error()
      } catch {
        throw new HttpError(400, 'That image is missing. Choose it again.')
      }
    }
    return this.updateProject(path, 'Could not save the avatar.', (project) => {
      delete project.avatar
      delete project.image
      if (avatar === 'letter') project.avatar = 'letter'
      if (avatar === 'image') Object.assign(project, { avatar: 'image', image })
    })
  }
  private async updateProject(path: string, failure: string, change: (project: Project) => void) {
    const saved = this.projectStore.projects.get(path)
    if (!saved && ![...this.store.threads.values()].some((thread) => thread.cwd === path))
      throw new HttpError(404, 'Project not found.')
    // A folder known only through its threads gets saved as a project to hold the change.
    const project = saved ?? { path, addedAt: new Date().toISOString() }
    const previous = { ...project }
    change(project)
    this.projectStore.projects.set(path, project)
    this.projectsEpoch++
    try {
      await this.projectStore.save()
    } catch {
      if (saved) this.projectStore.projects.set(path, previous)
      else this.projectStore.projects.delete(path)
      this.projectsEpoch++
      throw new HttpError(500, failure)
    }
    this.notify(false)
    return this.projects().find((item) => item.path === path)!
  }
  // Removes a project from the sidebar. With `threads: true` its threads are deleted too (none
  // may be running); otherwise it must have none. The folder on disk is never touched.
  async removeProject(input: unknown) {
    const { path, threads: withThreads } = projectSchema
      .extend({ threads: z.boolean().default(false) })
      .parse(input)
    const owned = [...this.store.threads.values()].filter((thread) => thread.cwd === path)
    if (owned.length && !withThreads)
      throw new HttpError(409, 'Delete this project’s threads before removing it.')
    // Threads that were just stopped finish exiting first.
    await Promise.all(owned.map((thread) => this.windDown(thread.id)))
    if (
      owned.some(
        (thread) =>
          isActive(thread.status) ||
          this.runs.has(thread.id) ||
          this.settingsUpdates.has(thread.id),
      )
    )
      throw new HttpError(409, 'Stop the running threads in this project first.')
    const project = this.projectStore.projects.get(path)
    if (!project && !owned.length) throw new HttpError(404, 'Project not found.')
    if (owned.length) {
      for (const thread of owned) this.store.threads.delete(thread.id)
      try {
        await this.store.save(owned.map((thread) => thread.id))
      } catch {
        for (const thread of owned) this.store.threads.set(thread.id, thread)
        throw new HttpError(500, 'Could not delete the project’s threads.')
      }
      for (const thread of owned) void this.browsers.close(thread.id)
    }
    if (project) {
      this.projectStore.projects.delete(path)
      this.projectsEpoch++
      try {
        await this.projectStore.save()
      } catch {
        this.projectStore.projects.set(path, project)
        this.projectsEpoch++
        this.notify(false)
        throw new HttpError(500, 'Could not remove the project.')
      }
    }
    this.notify()
    const kept = await this.cleanUpWorktrees(owned)
    return {
      ok: true,
      deletedThreads: owned.length,
      ...(kept.length ? { keptWorktrees: kept } : {}),
    }
  }
  get(id: string) {
    const thread = this.store.threads.get(id)
    if (!thread) throw new HttpError(404, 'Thread not found.')
    return thread
  }
  subscribe(listener: () => void) {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  // Counts notifications, so work shared between listeners (each open tab's live update) knows
  // when the state may have changed.
  version = 0
  // Per-thread revision for WebSocket cache-hit switching: bumped on any change to that thread
  // (or globally when an unscoped notify runs).
  threadRev(id: string) {
    return Math.max(this.threadRevs.get(id) ?? 0, this.globalRev)
  }
  private bumpRev(scope?: false | string | Iterable<string>) {
    if (scope === false) return
    const next = ++this.revCounter
    if (scope === undefined) {
      this.globalRev = next
    } else if (typeof scope === 'string') {
      this.threadRevs.set(scope, next)
    } else {
      for (const id of scope) this.threadRevs.set(id, next)
    }
  }
  private notify(scope?: false | string | Iterable<string>) {
    this.version++
    this.listMemo = undefined
    this.projectsMemo = undefined
    this.bumpRev(scope)
    for (const listener of this.listeners) listener()
  }
  private dirtyIds = new Set<string>()
  private dirtyAll = false
  private changed(id?: string | Iterable<string>) {
    // Searches can arrive before the batched notification increments version.
    this.lastSearch = undefined
    this.listMemo = undefined
    this.projectsMemo = undefined
    if (!id) {
      this.dirtyAll = true
      this.bumpRev(undefined)
    } else if (typeof id === 'string') {
      this.dirtyIds.add(id)
      this.bumpRev(id)
    } else {
      for (const item of id) {
        this.dirtyIds.add(item)
        this.bumpRev(item)
      }
    }
    // Batch text bursts so the browser is updated at most ten times a second, and the disk at
    // most once a second (only dirty threads are serialized; see ThreadStore.saveSoon).
    if (!this.timer)
      this.timer = setTimeout(() => {
        this.timer = undefined
        const ids = this.dirtyAll ? undefined : [...this.dirtyIds]
        this.dirtyIds.clear()
        this.dirtyAll = false
        this.store.saveSoon(() => {
          this.persistenceError =
            'Could not save conversations. Check disk space and permissions, then restart the server.'
          this.notify(false)
        }, ids)
        this.notify(ids)
      }, 100)
  }
  baseSnapshot() {
    return {
      threads: this.list(),
      projects: this.projects(),
      processes: this.processes.list(),
      browsers: this.browsers.list(),
      ui: this.ui.settings,
      activeTab: this.tabs.leader() ?? null,
      persistenceError: this.persistenceError,
    }
  }
  snapshot(id?: string) {
    return {
      ...this.baseSnapshot(),
      thread: id ? (this.store.threads.get(id) ?? null) : null,
    }
  }
  invalidateEnvCache() {
    this.envCache = undefined
    this.envPending = undefined
  }
  // Provider CLI + VS Code health: cached for 30s (keyed by configured executable paths) so
  // reloads don't spawn 3 subprocesses on every /api/bootstrap.
  private checkEnvironment() {
    const key = `${process.env.VSCODE_BIN ?? ''}\0${providerExecutable('codex')}\0${providerExecutable('claude')}`
    const now = Date.now()
    if (this.envCache && this.envCache.key === key && now - this.envCache.at < 30_000)
      return Promise.resolve(this.envCache.data)
    if (this.envPending && this.envPending.key === key) return this.envPending.promise
    const check = async (provider: Provider): Promise<ProviderHealth> => {
      try {
        const { stdout } = await exec(providerExecutable(provider), ['--version'], {
          timeout: 5_000,
        })
        return { installed: true, version: stdout.trim().split('\n')[0] }
      } catch {
        return { installed: false }
      }
    }
    const promise = Promise.all([check('codex'), check('claude'), vscodeAvailable()])
      .then(([codex, claude, vscode]) => {
        const data = { codex, claude, vscode }
        this.envCache = { key, at: Date.now(), data }
        if (this.envPending?.promise === promise) this.envPending = undefined
        return data
      })
      .catch((error) => {
        if (this.envPending?.promise === promise) this.envPending = undefined
        throw error
      })
    this.envPending = { key, promise }
    return promise
  }
  warmEnvironment() {
    void this.checkEnvironment().catch(() => {})
  }
  async bootstrap(): Promise<Bootstrap> {
    const { codex, claude, vscode } = await this.checkEnvironment()
    return {
      ui: this.ui.settings,
      threads: this.list(),
      projects: this.projects(),
      providers: { codex, claude },
      editors: { vscode },
      defaultCwd: homedir(),
    }
  }
  async create(input: unknown) {
    const data = createSchema.parse(input)
    // A chat lives in the chats folder ("No project"); so does a thread created there directly
    // (a chat's helper). The folder is only made for a chat.
    const cwd = data.noProject
      ? await ensureChatsRoot().catch(() => {
          throw new HttpError(500, 'Could not create the chats folder.')
        })
      : await resolveFolder(data.cwd)
    const chat = data.noProject || cwd === (await realpath(chatsRoot()).catch(() => null))
    // Creating a thread shouldn't wait for an agent's CLI (~0.3 s to list its models): check
    // the effort against a list already in memory, or create now and check in the background.
    const tuned = Boolean(data.effort || data.serviceTier)
    if (tuned && !data.model)
      throw new HttpError(400, 'Choose a model before selecting an effort level or service tier.')
    const models = tuned ? cachedModels(data.provider, cwd) : undefined
    if (models)
      try {
        checkEffort(models, data)
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : 'Invalid effort level.')
      }
    const now = new Date().toISOString()
    const thread: Thread = {
      id: crypto.randomUUID(),
      title: 'New thread',
      provider: data.provider,
      cwd,
      ...(chat ? { chat: true } : {}),
      model: data.model,
      effort: data.effort,
      ...(data.serviceTier ? { serviceTier: data.serviceTier } : {}),
      permissionMode: data.permissionMode ?? defaultPermission,
      status: 'idle',
      createdAt: now,
      updatedAt: now,
      messages: [],
      activities: [],
      approvals: [],
    }
    this.store.threads.set(thread.id, thread)
    try {
      await this.store.save(thread.id)
    } catch {
      this.store.threads.delete(thread.id)
      throw new HttpError(500, 'Could not save the new thread.')
    }
    if (!chat && !this.projectStore.projects.has(cwd)) {
      // Keep the folder in the sidebar even after its threads are deleted. Best effort:
      // the thread already exists, and the folder still appears while it has threads.
      this.projectStore.projects.set(cwd, { path: cwd, addedAt: now })
      await this.projectStore.save().catch(() => this.projectStore.projects.delete(cwd))
    }
    this.notify()
    if (tuned && !models) void this.checkNewThreadSettings(thread)
    return thread
  }
  // The background check for a thread created before its agent's model list was loaded. Saved
  // choices were valid when picked; if one no longer is, fall back to the default effort/tier.
  private async checkNewThreadSettings(thread: Thread) {
    const chosen = { model: thread.model, effort: thread.effort, serviceTier: thread.serviceTier }
    // The CLI not answering says nothing about the setting: keep it.
    const models = await getModels(thread.provider, thread.cwd).catch(() => undefined)
    if (!models) return
    try {
      checkEffort(models, chosen)
    } catch {
      const current = this.store.threads.get(thread.id)
      // Only if the settings are still the ones checked (you may have changed them since).
      if (
        !current ||
        current.effort !== chosen.effort ||
        current.serviceTier !== chosen.serviceTier ||
        current.model !== chosen.model
      )
        return
      current.effort = ''
      delete current.serviceTier
      current.updatedAt = new Date().toISOString()
      await this.store.save(current.id).catch(() => {})
      this.notify()
    }
  }
  async updateSettings(id: string, input: unknown) {
    const thread = this.get(id)
    if ((await this.windDown(id)) || this.settingsUpdates.has(id))
      throw new HttpError(
        409,
        'Wait until the current operation finishes before changing agent settings.',
      )
    const { provider = thread.provider, ...data } = settingsSchema
      .extend({ provider: z.enum(['codex', 'claude']).optional() })
      .parse(input)
    // A started thread can switch agents too: a session can't move to another agent, so the
    // current one is parked (resumed if you switch back) and the new agent gets a recap of
    // what it missed with its next turn (server/handoff.ts).
    const switching = provider !== thread.provider && (thread.messages.length || thread.sessionId)
    if (switching && thread.approvals.length)
      throw new HttpError(409, 'Answer the agent first, then switch.')
    this.settingsUpdates.add(id)
    try {
      try {
        await validateEffort(provider, thread.cwd, data)
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : 'Invalid effort level.')
      }
      const previous = {
        provider: thread.provider,
        model: thread.model,
        effort: thread.effort,
        permissionMode: thread.permissionMode,
        serviceTier: thread.serviceTier,
        sessionId: thread.sessionId,
        claudeEntry: thread.claudeEntry,
        sessions: thread.sessions,
        handoff: thread.handoff,
        rewind: thread.rewind,
        todos: thread.todos,
      }
      if (switching) switchAgent(thread, provider)
      Object.assign(thread, data, { provider })
      try {
        await this.store.save(thread.id)
      } catch {
        Object.assign(thread, previous)
        throw new HttpError(500, 'Could not save agent settings.')
      }
      this.notify()
      return thread
    } finally {
      this.settingsUpdates.delete(id)
    }
  }
  // Local or worktree, chosen before the first message (the worktree is made on the first send).
  async setWorktree(id: string, input: unknown) {
    const { enabled } = z.object({ enabled: z.boolean() }).parse(input)
    const thread = this.get(id)
    if (thread.messages.length || thread.sessionId || thread.worktree || this.runs.has(id))
      throw new HttpError(409, 'Start a new thread to change where it works.')
    if (enabled && !(await repoRoot(thread.cwd)))
      throw new HttpError(400, 'Worktrees need a git repository; this project isn’t one.')
    const previous = thread.useWorktree
    if (enabled) thread.useWorktree = true
    else delete thread.useWorktree
    try {
      await this.store.save(thread.id)
    } catch {
      thread.useWorktree = previous
      throw new HttpError(500, 'Could not save the thread.')
    }
    this.notify()
    return thread
  }
  // Makes the thread's worktree on its first turn (shown as a step), or checks it's still there.
  private async prepareWorktree(thread: Thread, touch: () => void) {
    if (thread.worktree) {
      if (!(await stat(thread.worktree.path).catch(() => null)))
        throw new Error(
          `This thread’s worktree is gone (${thread.worktree.path}). Start a new thread to keep working.`,
        )
      return
    }
    const step: Activity = {
      id: `worktree:${thread.id}`,
      label: 'Worktree',
      title: 'Create a worktree for this thread',
      status: 'running',
      startedAt: new Date().toISOString(),
    }
    thread.activities.push(step)
    touch()
    try {
      thread.worktree = await createWorktree(thread.cwd, thread.id)
    } catch (error) {
      step.status = 'failed'
      step.output = error instanceof Error ? error.message : String(error)
      throw isWorktreeError(error) ? error : new Error('Could not create the worktree.')
    }
    delete thread.useWorktree
    const { branch, path, setupMs, copied, cloned } = thread.worktree
    step.status = 'completed'
    step.title = `Create worktree ${branch} (${(setupMs / 1000).toFixed(2)}s)`
    step.detail = path
    const notes = [
      ...(cloned?.length ? [`Cloned ${cloned.join(', ')} from .worktreeinclude.`] : []),
      ...(copied ? [`Copied ${copied} file${copied === 1 ? '' : 's'} from .worktreeinclude.`] : []),
    ]
    step.output = notes.length ? notes.join(' ') : undefined
    // Saved right away: the worktree exists now, whatever happens to the turn.
    await this.store.save(thread.id).catch(() => {})
    touch()
  }
  // After deleting threads: remove their worktrees when nothing in them would be lost. One with
  // uncommitted changes is kept (its path is returned). Branches always stay.
  private async cleanUpWorktrees(threads: Thread[]) {
    // A chat's folder goes only if it's empty: files the agent made there stay.
    await Promise.all(
      threads.map((thread) =>
        thread.chatFolder ? removeChatFolder(thread.chatFolder).catch(() => {}) : undefined,
      ),
    )
    // Every worktree's changes check at once (each is a `git status`), then the removals, one at
    // a time (they share their repository's worktree list, and each is only a move now).
    const worktrees = threads.flatMap((thread) => (thread.worktree ? [thread.worktree] : []))
    const changes = await Promise.all(worktrees.map((worktree) => worktreeChanges(worktree)))
    const kept: string[] = []
    for (const [index, worktree] of worktrees.entries()) {
      if (changes[index]) {
        kept.push(worktree.path)
        continue
      }
      await removeWorktree(worktree).catch(() => kept.push(worktree.path))
    }
    return kept
  }
  async send(id: string, input: unknown) {
    const { text, attachments: requested } = promptSchema.parse(input)
    const thread = this.get(id)
    // You wrote: a lead may again react to its helpers' reports on its own.
    delete thread.autoTurns
    delete thread.resumedAfterRestart
    let attachments
    try {
      attachments = await this.uploads.resolve(requested)
    } catch (error) {
      if (error instanceof UploadError) throw new HttpError(400, error.message)
      throw error
    }
    if (this.persistenceError) throw new HttpError(500, this.persistenceError)
    if (this.settingsUpdates.has(id))
      throw new HttpError(409, 'Agent settings are still saving. Try sending again.')
    const images = attachments.map((item) => ({
      path: this.uploads.imagePath(item.id),
      mimeType: item.mimeType,
    }))
    const message = {
      id: crypto.randomUUID(),
      role: 'user' as const,
      text,
      createdAt: new Date().toISOString(),
      ...(attachments.length ? { attachments } : {}),
    }
    const running = await this.windDown(id)
    // The agent is waiting on its question: a message you send instead of picking an option is
    // your answer ("Something else"), for each question in it.
    const question = running && thread.approvals.find((item) => item.questions?.length)
    if (running && question && text.trim() && running.approvals.has(question.id)) {
      thread.messages.push({ ...message, answered: true })
      thread.updatedAt = message.createdAt
      this.approve(
        id,
        question.id,
        true,
        Object.fromEntries(question.questions!.map((item) => [item.question, text.trim()])),
      )
      // Images can't go into an answer; they follow as a message the agent sees next.
      if (images.length)
        void running.steer?.({ prompt: 'Images for my answer above.', images }).catch(() => false)
      return { accepted: true, answered: true }
    }
    if (running) return this.steer(thread, running, message, images)
    const previous = structuredClone(thread)
    thread.messages.push(message)
    const firstMessage = thread.title === 'New thread'
    if (firstMessage) {
      thread.title = text.slice(0, 60) || attachments[0]?.name.slice(0, 60) || 'Image'
      thread.titleSource = 'message'
    }
    try {
      await this.startTurn(thread, text, images, message.id)
    } catch (error) {
      this.store.threads.set(id, previous)
      throw error
    }
    // Codex doesn't name threads, so one is written right away; Claude's is read back as soon as
    // it starts replying (see lookForTitle).
    if (firstMessage && thread.provider === 'codex') void this.autoTitle(id)
    return { accepted: true }
  }
  // Replaces your last message (once its turn has ended: finished, stopped, or failed) and runs
  // it again; Retry sends it unchanged. The agent's memory is rewound to before that turn (see
  // TurnCheckpoint); files it changed stay changed.
  async edit(id: string, input: unknown) {
    const { messageId } = z.object({ messageId: z.string().min(1).max(200) }).parse(input)
    const { text, attachments: requested } = promptSchema.parse(input)
    const thread = this.get(id)
    if (await this.windDown(id))
      throw new HttpError(409, 'Stop the agent before editing a message.')
    const target = editableMessage(thread)
    if (!target || target.id !== messageId)
      throw new HttpError(409, 'Only your last message can be edited or retried.')
    let attachments
    try {
      attachments = await this.uploads.resolve(requested)
    } catch (error) {
      if (error instanceof UploadError) throw new HttpError(400, error.message)
      throw error
    }
    if (this.persistenceError) throw new HttpError(500, this.persistenceError)
    if (this.settingsUpdates.has(id))
      throw new HttpError(409, 'Agent settings are still saving. Try sending again.')
    const previous = structuredClone(thread)
    const checkpoint = target.turn!
    thread.messages = thread.messages.slice(0, thread.messages.indexOf(target))
    const message: Message = {
      id: crypto.randomUUID(),
      role: 'user',
      text,
      createdAt: new Date().toISOString(),
      ...(attachments.length ? { attachments } : {}),
    }
    thread.messages.push(message)
    // The turn being taken back carried a recap (the first after switching agents): send it
    // again, since the agent loses it with the turn.
    if (target.handoff) thread.handoff = target.handoff
    if (checkpoint.fresh) {
      // It was the session's first turn: start over with a new session.
      thread.sessionId = undefined
      thread.claudeEntry = undefined
      thread.rewind = undefined
    } else {
      thread.rewind = checkpoint
      if (checkpoint.claudeResumeAt) thread.claudeEntry = checkpoint.claudeResumeAt
    }
    try {
      await this.startTurn(
        thread,
        text,
        attachments.map((item) => ({
          path: this.uploads.imagePath(item.id),
          mimeType: item.mimeType,
        })),
        message.id,
      )
    } catch (error) {
      this.store.threads.set(id, previous)
      throw error
    }
    return { accepted: true }
  }
  // A message sent while the agent works: hand it to the live run if the provider can take it,
  // otherwise queue it to run as soon as the current turn ends.
  private async steer(
    thread: Thread,
    run: Run,
    message: Message,
    images: PromptImage[],
  ): Promise<{ accepted: true; steered: boolean }> {
    thread.messages.push(message)
    thread.updatedAt = message.createdAt
    this.notify()
    let steered = false
    try {
      steered = (await run.steer?.({ prompt: message.text, images })) ?? false
    } catch {
      steered = false
    }
    if (!steered && run.controller.signal.aborted) {
      // Stopped while we were handing it over: stop means stop, so never start another turn.
      message.unsent = true
    } else if (!steered) {
      // Queue on whichever run is active now (the turn may have ended and a queued follow-up
      // started meanwhile); with none running, this message starts the next turn itself.
      const current = this.runs.get(thread.id)
      if (current?.controller.signal.aborted) message.unsent = true
      else if (current) {
        message.queued = true
        current.queued.push({ messageId: message.id, text: message.text, images })
      } else await this.startTurn(thread, message.text, images, message.id)
    }
    this.changed(thread.id)
    return { accepted: true, steered }
  }
  // Starts a turn for messages already in the thread.
  private async startTurn(thread: Thread, text: string, images: PromptImage[], messageId?: string) {
    const id = thread.id
    if (this.runs.has(id)) throw new HttpError(409, 'This thread is already working.')
    const now = new Date().toISOString()
    thread.status = 'starting'
    thread.updatedAt = now
    thread.startedAt = now
    thread.completedAt = undefined
    thread.error = undefined
    thread.activities = []
    thread.approvals = []
    // A new turn starts without a checklist (the last one is kept on its turn's message).
    thread.todos = undefined
    const controller = new AbortController()
    const approvals = new Map<string, (answer: boolean | Record<string, string>) => void>()
    // `done` stays pending while the run is in `runs`: windDown loops on it, and a settled
    // `done` for a run still there would spin forever without yielding to the event loop.
    let ended!: () => void
    const run: Run = {
      controller,
      approvals,
      done: new Promise<void>((resolve) => (ended = resolve)),
      queued: [],
      messageId,
    }
    // Reserve before any I/O; later messages steer this run instead of starting another.
    this.runs.set(id, run)
    try {
      await this.store.save(id)
    } catch {
      this.runs.delete(id)
      ended()
      throw new HttpError(500, 'Could not save the message.')
    }
    // Stopped while its message was saved: stop() already marked it, so the agent never starts.
    if (controller.signal.aborted) {
      this.runs.delete(id)
      ended()
      // A lead's delegate_task may be waiting on this sub-agent.
      if (thread.delegateOf) void this.delegationEnded(thread)
      this.notify()
      return
    }
    this.notify()
    run.done = this.execute(thread, text, images, run).finally(() => {
      // execute leaves `runs` in its finally, but not if it throws before its try.
      if (this.runs.get(id) === run) {
        this.runs.delete(id)
        if (thread.delegateOf) void this.delegationEnded(thread)
      }
      ended()
    })
  }
  private async execute(thread: Thread, prompt: string, images: PromptImage[], run: Run) {
    const touch = () => {
      thread.updatedAt = new Date().toISOString()
      // A sub-agent's card in its lead follows along.
      if (thread.delegateOf) this.syncDelegation(thread)
      this.changed(thread.delegateOf ? [thread.id, thread.delegateOf] : thread.id)
    }
    const working = () => {
      // Never back to working once stopped (the agent may still send a little while it exits).
      if (!thread.approvals.length && !run.controller.signal.aborted) thread.status = 'working'
    }
    // Claude Code writes its session title a moment after the prompt, before its first reply, so
    // look for it as soon as the agent starts answering instead of only when the turn ends.
    // While it's still missing, look again at most every 3 seconds.
    let titleCheckedAt = 0
    const lookForTitle = () => {
      if (thread.provider !== 'claude' || thread.titleSource !== 'message' || !thread.sessionId)
        return
      if (Date.now() - titleCheckedAt < 3_000) return
      titleCheckedAt = Date.now()
      void this.autoTitle(thread.id)
    }
    // The message that started this turn records how to take the turn back (for editing it
    // after a stop). Claude: resume from the conversation's latest entry and drop this prompt.
    const started = run.messageId
      ? thread.messages.find((message) => message.id === run.messageId)
      : undefined
    // A tool's content joins the agent's latest reply in this turn; if the agent hasn't
    // written anything since the user's message, it gets a reply of its own.
    const attach = (block: Block) => {
      const last = thread.messages.at(-1)
      if (last?.role === 'assistant') last.blocks = [...(last.blocks ?? []), block]
      else
        thread.messages.push({
          id: `tool:${crypto.randomUUID()}`,
          role: 'assistant',
          text: '',
          createdAt: new Date().toISOString(),
          blocks: [block],
        })
      touch()
    }
    // Where this turn starts in the thread, for its status cards (status-cards.ts).
    const turnFrom = () => (started ? thread.messages.indexOf(started) : -1)
    const promptId = crypto.randomUUID()
    // Run again (an edit): its old checklist goes; the new one is saved when this run ends.
    if (started) started.todos = undefined
    if (started)
      started.turn =
        thread.provider === 'codex'
          ? undefined // Filled in once Codex reports the turn's id.
          : !thread.sessionId
            ? { fresh: true, claudePrompt: promptId }
            : thread.claudeEntry
              ? { claudeResumeAt: thread.claudeEntry, claudePrompt: promptId }
              : undefined
    // Which agent ran this turn, and (after a switch) the recap of what it missed, sent ahead
    // of the prompt (server/handoff.ts). The turn keeps its handoff, so an edit that takes the
    // turn back sends the recap again.
    const handoff = thread.handoff
    const recap = handoff ? handoffRecap(thread, started?.id) : ''
    if (started) {
      started.provider = thread.provider
      if (handoff) started.handoff = handoff
      else delete started.handoff
    }
    const context: ProviderContext = {
      thread,
      cwd: workdir(thread),
      prompt: recap + prompt,
      images,
      promptId,
      rewind: thread.rewind,
      rewound: (ok) => {
        thread.rewind = undefined
        if (!ok && started) started.rewindFailed = true
        touch()
      },
      entry: (id) => {
        thread.claudeEntry = id
      },
      turnStarted: (turnId) => {
        if (started) started.turn = { codexTurn: turnId }
        // Codex took the turn, recap included.
        if (thread.handoff === handoff) thread.handoff = undefined
      },
      signal: run.controller.signal,
      session: (id) => {
        thread.sessionId = id
        // Claude reports its session once it has the prompt, recap included.
        if (thread.provider === 'claude' && thread.handoff === handoff) thread.handoff = undefined
        working()
        touch()
      },
      text: (id, text, replace) => {
        const messageId = `${thread.provider}:${id}`
        // Most chunks extend the last reply. Earlier messages can still receive corrections.
        const last = thread.messages.at(-1)
        const existing =
          last?.id === messageId
            ? last
            : thread.messages.find((message) => message.id === messageId)
        if (existing) {
          if (existing !== last || (replace && searchFilterCache.get(thread)?.lastRef === existing))
            searchFilterCache.delete(thread)
          existing.text = replace ? text : existing.text + text
        } else
          thread.messages.push({
            id: messageId,
            role: 'assistant',
            text,
            createdAt: new Date().toISOString(),
          })
        working()
        touch()
        lookForTitle()
      },
      activity: (activity) => {
        const index = thread.activities.findIndex((item) => item.id === activity.id)
        if (index < 0) thread.activities.push({ ...activity, startedAt: new Date().toISOString() })
        else {
          const old = thread.activities[index]
          thread.activities[index] = {
            ...old,
            ...activity,
            label: activity.label === 'Tool' ? old.label : activity.label,
            summary: activity.summary ?? old.summary,
            title: activity.title ?? old.title,
            detail: activity.detail ?? old.detail,
            output: activity.output ?? old.output,
          }
        }
        working()
        touch()
        lookForTitle()
      },
      tools: {
        cwd: workdir(thread),
        processes: projectProcesses(this.processes, thread),
        browser: {
          page: () => this.browsers.page(thread.id),
          openPage: () => this.browsers.openPage(thread.id),
          newTab: () => this.browsers.newTab(thread.id),
          tabs: () => this.browsers.tabs(thread.id),
          switchTab: (id) => this.browsers.switchTab(thread.id, id),
          closeTab: (id) => this.browsers.closeTab(thread.id, id),
          takeLog: () => this.browsers.takeLog(thread.id),
          addMock: (mock) => this.browsers.addMock(thread.id, mock),
          mocks: () => this.browsers.mocks(thread.id),
          clearMocks: (url) => this.browsers.clearMocks(thread.id, url),
          checkUrl: (url) => this.browsers.checkUrl(url),
          close: () => this.browsers.close(thread.id),
          recordSnapshot: (snapshot) => this.browsers.recordSnapshot(thread.id, snapshot),
          refName: (ref) => this.browsers.refName(thread.id, ref),
        },
        saveImage: (bytes) => this.uploads.saveImage(bytes),
        saveHtml: (html) => this.uploads.saveHtml(html),
        renderHtml: async (html, libraries) => {
          const theme = this.ui.settings.theme === 'dark' ? 'dark' : 'light'
          const page = pageDocument({
            html,
            theme: themeCss(previewTokens[theme], theme === 'dark'),
            inline: true,
            // Finished, not mid-animation, in the screenshot.
            still: true,
            libraries: await loadLibraries(libraries),
          })
          return { ...(await this.browsers.renderPage(page)), theme }
        },
        showHtml: (block) => {
          if (replaceHtmlBlock(thread.messages, turnFrom(), block)) {
            touch()
            return 'replaced'
          }
          attach(block)
          return 'created'
        },
        saveMedia: (file, kind) => this.uploads.saveMedia(file, kind),
        rename: async (title) => (await this.rename(thread.id, { title })).title,
        addProject: async (path, { create, check }) => {
          try {
            return await this.addProjectAt({ path, create, check })
          } catch (error) {
            // HttpErrors (folder missing, couldn't create or save) as messages the agent reads.
            if (error instanceof HttpError) throw new ToolError(error.message)
            throw error
          }
        },
        readThread: async (reference, before) => this.readSharedThread(thread, reference, before),
        threads: this.threadControl(thread),
        delegates: this.delegateControl(thread, run, attach),
        // ask_user: the same question card and answers as Claude's own AskUserQuestion.
        ask: ({ title, questions }) =>
          context.ask!({ id: `ask:${crypto.randomUUID()}`, title, questions }),
        // request_secret: waits like a question; the value goes from the card straight to the
        // env file (provideSecret), and only where it went comes back here.
        askSecret: ({ name, reason, file }) =>
          new Promise<{ file: string; addedToGitignore: boolean } | null>((resolve, reject) => {
            if (run.controller.signal.aborted) {
              reject(new Error('Turn stopped.'))
              return
            }
            const id = `secret:${crypto.randomUUID()}`
            thread.approvals.push({
              id,
              title: `A secret for ${name}`,
              detail: '',
              secret: { name, reason, file },
            })
            thread.status = 'waiting'
            run.approvals.set(id, (answer) =>
              resolve(
                typeof answer === 'object' && answer.file
                  ? { file: answer.file, addedToGitignore: answer.addedToGitignore === 'true' }
                  : null,
              ),
            )
            touch()
            if (thread.parentId) void this.reportToLead(thread, 'waiting')
            if (thread.delegateOf) void this.delegationWaiting(thread)
          }),
        setTodos: (todos) => {
          thread.todos = todos.length ? todos : undefined
          touch()
        },
        attach,
        // A status card (show_status): updated in place when this turn already has one with
        // that id (fields left out keep their value), otherwise added like any tool content.
        showStatus: (card) => {
          const now = new Date().toISOString()
          if (updateStatusCard(thread.messages, turnFrom(), card, now)) {
            touch()
            return 'updated'
          }
          attach(newStatusBlock(card, now))
          return 'created'
        },
      },
      onSteer: (handler) => {
        run.steer = handler
      },
      approve: (approval) =>
        new Promise<boolean>((resolve, reject) => {
          if (run.controller.signal.aborted) {
            reject(new Error('Turn stopped.'))
            return
          }
          thread.approvals.push(approval)
          thread.status = 'waiting'
          run.approvals.set(approval.id, (answer) => resolve(answer !== false))
          touch()
          if (thread.parentId) void this.reportToLead(thread, 'waiting')
          if (thread.delegateOf) void this.delegationWaiting(thread)
        }),
      // A question waits like an approval, but resolves with your answers (null if skipped).
      ask: ({ id, title, questions }) =>
        new Promise<Record<string, string> | null>((resolve, reject) => {
          if (run.controller.signal.aborted) {
            reject(new Error('Turn stopped.'))
            return
          }
          thread.approvals.push({ id, title, detail: '', questions })
          thread.status = 'waiting'
          run.approvals.set(id, (answer) => resolve(typeof answer === 'object' ? answer : null))
          touch()
          if (thread.parentId) void this.reportToLead(thread, 'waiting')
          if (thread.delegateOf) void this.delegationWaiting(thread)
        }),
      todos: (todos) => {
        thread.todos = todos.length ? todos : undefined
        touch()
      },
      background: (tasks) => {
        thread.background = tasks.length ? tasks : undefined
        touch()
      },
      // The agent's latest reply in this turn is an answer: keep it in view when the turn folds.
      replied: () => {
        // From the message that started this turn (a message queued meanwhile comes later).
        const turnStart = started
          ? thread.messages.indexOf(started)
          : thread.messages.map((message) => message.role).lastIndexOf('user')
        const reply = thread.messages
          .slice(turnStart + 1)
          .reverse()
          .find((message) => message.role === 'assistant' && message.text.trim())
        if (!reply || reply.endsReply) return
        reply.endsReply = true
        touch()
      },
    }
    try {
      // A chat gets its own folder on its first turn, named from its first message.
      // (Not for a sub-agent: it works in its lead's folder.)
      if (thread.chat && !thread.chatFolder && !thread.workIn) {
        const first = thread.messages.find((message) => message.role === 'user')
        thread.chatFolder = await createChatFolder(
          thread.cwd,
          thread.id,
          first?.text ?? thread.title,
        )
        await this.store.save(thread.id).catch(() => {})
        context.cwd = workdir(thread)
        context.tools.cwd = context.cwd
      }
      // A worktree thread gets its worktree on its first turn (and must still have it later).
      if ((thread.useWorktree || thread.worktree) && !thread.workIn) {
        await this.prepareWorktree(thread, touch)
        context.cwd = workdir(thread)
        context.tools.cwd = context.cwd
      }
      try {
        await this.runners[thread.provider](context)
      } catch (error) {
        // Claude refused the rewind (the dropped range held something unexpected): run the
        // edit as a plain follow-up instead, keeping the old turn in its memory.
        if (
          !context.rewind ||
          run.controller.signal.aborted ||
          !(error instanceof Error && error.message.includes(rewindRefused))
        )
          throw error
        context.rewound?.(false)
        if (started) started.turn = undefined
        await this.runners[thread.provider]({ ...context, rewind: undefined })
      }
      // A finished run has used up the rewind it was given, whether or not it said so.
      if (context.rewind && thread.rewind === context.rewind) thread.rewind = undefined
      thread.status = run.controller.signal.aborted ? 'interrupted' : 'completed'
    } catch (error) {
      thread.status = run.controller.signal.aborted ? 'interrupted' : 'failed'
      if (!run.controller.signal.aborted)
        thread.error = error instanceof Error ? error.message : 'The provider failed.'
    } finally {
      // The turn ended here (not cut off by a restart): the next one may be continued again.
      delete thread.resumedAfterRestart
      for (const resolve of run.approvals.values()) resolve(false)
      run.approvals.clear()
      thread.approvals = []
      thread.background = undefined
      // A status card still running when the turn ends didn't finish (never spins forever).
      stopRunningCards(thread.messages, turnFrom(), new Date().toISOString())
      // The turn keeps its checklist as it ended (see Message.todos).
      if (started && thread.todos?.length) started.todos = thread.todos
      thread.activities = thread.activities.map((activity) =>
        activity.status === 'running'
          ? { ...activity, status: thread.status === 'completed' ? 'completed' : 'failed' }
          : activity,
      )
      // A stopped turn keeps the time you stopped it (it was shown as stopped then).
      if (!(run.controller.signal.aborted && thread.completedAt))
        thread.completedAt = new Date().toISOString()
      if (thread.status === 'completed')
        this.browserStats.record(thread.provider, thread.activities)
      // Unread unless you're looking at it somewhere (any browser, profile, or phone).
      if (
        (thread.status === 'completed' || thread.status === 'failed') &&
        !this.tabs.isWatching(thread.id)
      )
        thread.unread = true
      touch()
      this.runs.delete(thread.id)
      // Messages queued during the turn go out together as the next turn, unless it was stopped.
      const queued = run.queued
      for (const item of queued) {
        const message = thread.messages.find((entry) => entry.id === item.messageId)
        if (!message) continue
        delete message.queued
        if (run.controller.signal.aborted) message.unsent = true
      }
      if (queued.length && !run.controller.signal.aborted)
        void this.startTurn(
          thread,
          queued
            .map((item) => item.text)
            .filter(Boolean)
            .join('\n\n'),
          queued.flatMap((item) => item.images),
        ).catch((error: unknown) => {
          thread.error = error instanceof Error ? error.message : 'Could not send queued messages.'
          this.notify()
        })
      // A helper's work is done (no follow-up started): its lead hears about it. A stop isn't
      // reported (you or the lead did it).
      if (
        thread.parentId &&
        !this.runs.has(thread.id) &&
        (thread.status === 'completed' || thread.status === 'failed')
      )
        void this.reportToLead(thread, thread.status)
      // A sub-agent's run ended (no follow-up started): its card settles, and whoever waits on
      // it (the lead's delegate_task call, or the lead itself for a background one) hears.
      if (thread.delegateOf && !this.runs.has(thread.id)) void this.delegationEnded(thread)
      // Tell every tab first, then save: the save doesn't change what they show.
      this.notify()
      try {
        await this.store.save(thread.delegateOf ? [thread.id, thread.delegateOf] : thread.id)
      } catch {
        this.persistenceError =
          'Could not save conversations. Check disk space and permissions, then restart the server.'
        this.notify()
      }
      // A last look in case the title wasn't written yet during the turn (if not, the next turn
      // tries again).
      if (thread.provider === 'claude' && thread.titleSource === 'message' && thread.sessionId)
        void this.autoTitle(thread.id)
    }
  }
  // Replaces the automatic first-message title with an AI one (see titles.ts): Claude's own
  // session title, or a quick Luna call for Codex. Never touches a title you or the agent set.
  private titling = new Set<string>()
  private async autoTitle(id: string) {
    const thread = this.store.threads.get(id)
    if (!thread || thread.titleSource !== 'message' || this.titling.has(id)) return
    this.titling.add(id)
    try {
      const title =
        thread.provider === 'claude'
          ? thread.sessionId
            ? await this.titles.claudeSession(thread.sessionId, workdir(thread))
            : undefined
          : await this.titles.codex(this.conversation(thread))
      // Renamed meanwhile (or deleted)? Then keep that.
      const current = this.store.threads.get(id)
      if (title && current?.titleSource === 'message') this.applyTitle(current, title)
    } catch {
      // The first-message title stays.
    } finally {
      this.titling.delete(id)
    }
  }
  // What a title is written from: your first message and the latest reply.
  private conversation(thread: Thread) {
    const first = thread.messages.find((message) => message.role === 'user')
    const reply = [...thread.messages].reverse().find((message) => message.role === 'assistant')
    return [
      `User: ${first?.text || thread.title}`,
      reply?.text ? `Assistant (latest reply): ${reply.text.slice(0, 1000)}` : '',
    ]
      .filter(Boolean)
      .join('\n\n')
  }
  private applyTitle(thread: Thread, title: string) {
    thread.title = title
    thread.titleSource = 'ai'
    this.changed(thread.id)
    // Codex's own apps show the same name (best effort).
    if (thread.provider === 'codex' && thread.sessionId)
      void this.titles.nameCodexThread(thread.sessionId, title).catch(() => {})
  }
  // "Regenerate title": a fresh title from the conversation (Haiku for Claude, Luna for Codex).
  async regenerateTitle(id: string) {
    const thread = this.get(id)
    if (!thread.messages.some((message) => message.role === 'user'))
      throw new HttpError(409, 'Send a message first.')
    let title: string | undefined
    try {
      title = await (thread.provider === 'claude' ? this.titles.claude : this.titles.codex)(
        this.conversation(thread),
      )
    } catch {
      title = undefined
    }
    if (!title) throw new HttpError(502, 'Couldn’t write a title right now. Try again.')
    this.applyTitle(thread, title)
    return thread
  }
  // Answers an approval (allow or decline), or a question (allow with answers, or skip).
  approve(id: string, approvalId: string, allow: boolean, answers?: Record<string, string>) {
    const thread = this.get(id),
      run = this.runs.get(id),
      resolve = run?.approvals.get(approvalId)
    if (!run || !resolve) throw new HttpError(409, 'This approval is no longer pending.')
    run.approvals.delete(approvalId)
    thread.approvals = thread.approvals.filter((item) => item.id !== approvalId)
    thread.status = thread.approvals.length ? 'waiting' : 'working'
    resolve(allow ? (answers ?? true) : false)
    this.changed(thread.id)
    return { ok: true }
  }
  // request_secret: the value you typed goes into the env file and is dropped right after; the
  // agent learns only where it was saved. Never stored, returned, or logged.
  async provideSecret(id: string, approvalId: string, value: string) {
    const thread = this.get(id),
      run = this.runs.get(id),
      resolve = run?.approvals.get(approvalId),
      secret = thread.approvals.find((item) => item.id === approvalId)?.secret
    if (!run || !resolve || !secret) throw new HttpError(409, 'This request is no longer pending.')
    let saved: Awaited<ReturnType<typeof saveSecret>>
    try {
      saved = await saveSecret(workdir(thread), secret.file, secret.name, value)
    } catch (error) {
      // By name, not instanceof (hot reloads); its messages never include the value.
      if (error instanceof Error && error.name === 'SecretFileError')
        throw new HttpError(400, error.message)
      throw new HttpError(500, 'Couldn’t save the secret.')
    }
    run.approvals.delete(approvalId)
    thread.approvals = thread.approvals.filter((item) => item.id !== approvalId)
    thread.status = thread.approvals.length ? 'waiting' : 'working'
    resolve({ file: saved.file, addedToGitignore: String(saved.addedToGitignore) })
    this.changed(thread.id)
    return { ok: true, file: saved.file, addedToGitignore: saved.addedToGitignore }
  }
  // Orchestration tools (tools/threads.ts): what a lead thread may do with its helper threads.
  // Only its own helpers, and a helper can't start helpers of its own.
  private threadControl(lead: Thread): ThreadControl {
    const helpers = () =>
      [...this.store.threads.values()].filter((item) => item.parentId === lead.id)
    const helper = (reference: string) => {
      const id = threadIdFrom(reference)
      const found = id ? this.store.threads.get(id) : undefined
      if (!found || found.parentId !== lead.id)
        throw new ToolError('That isn’t one of your helper threads (see list_threads for ids).')
      return found
    }
    const refuse = (error: unknown): never => {
      throw new ToolError(error instanceof Error ? error.message : 'That didn’t work.')
    }
    return {
      // Helpers always get a worktree in a git project, so they can't collide.
      start: async ({ task, title, agent }) => {
        if (lead.parentId) throw new ToolError('Helper threads can’t start helpers of their own.')
        const running = helpers().filter((item) => isActive(item.status) || this.runs.has(item.id))
        if (running.length >= maxRunningHelpers)
          throw new ToolError(
            `${maxRunningHelpers} helpers are already running. Wait for one to report back, or stop one.`,
          )
        const provider = agent ?? lead.provider
        const worktree = Boolean(await repoRoot(lead.cwd))
        // The same agent keeps this thread's model and effort; the other agent uses its default.
        const created = await this.create({
          provider,
          cwd: lead.cwd,
          ...(provider === lead.provider
            ? { model: lead.model, effort: lead.effort, serviceTier: lead.serviceTier }
            : {}),
          permissionMode: lead.permissionMode,
        }).catch(refuse)
        created.parentId = lead.id
        created.title = title || task.replace(/\s+/g, ' ').slice(0, 60)
        created.titleSource = title ? 'custom' : 'message'
        try {
          if (worktree) await this.setWorktree(created.id, { enabled: true })
          await this.send(created.id, { text: helperBrief(lead, task) })
        } catch (error) {
          await this.remove(created.id).catch(() => {})
          refuse(error)
        }
        return { id: created.id, title: created.title, agent: agentName(provider), worktree }
      },
      message: async (reference, text) => {
        const target = helper(reference)
        await this.send(target.id, { text }).catch(refuse)
        return `Sent to "${target.title}". It reports back here when it finishes.`
      },
      list: () => {
        const all = helpers()
        if (!all.length) return 'No helper threads yet (start_thread starts one).'
        return all
          .map((item) => {
            const reply = [...item.messages]
              .reverse()
              .find((message) => message.role === 'assistant' && message.text.trim())
            const status =
              item.status === 'waiting'
                ? 'waiting for the user'
                : item.status === 'interrupted'
                  ? 'stopped'
                  : item.status
            return [
              `- "${item.title}" (id ${item.id}) · ${agentName(item.provider)} · ${status}`,
              item.worktree ? ` · branch ${item.worktree.branch}` : '',
              reply ? `\n  Latest reply: ${reply.text.replace(/\s+/g, ' ').slice(0, 300)}` : '',
            ].join('')
          })
          .join('\n')
      },
      stop: async (reference) => {
        const target = helper(reference)
        if (!isActive(target.status) && !this.runs.has(target.id))
          return `"${target.title}" isn’t running.`
        await this.stop(target.id).catch(refuse)
        return `Stopped "${target.title}".`
      },
      remove: async (reference) => {
        const target = helper(reference)
        if (isActive(target.status) || this.runs.has(target.id)) {
          await this.stop(target.id).catch(refuse)
          await this.windDown(target.id)
        }
        const result = await this.remove(target.id).catch(refuse)
        return result.keptWorktrees
          ? `Deleted "${target.title}". Its worktree has uncommitted changes, so it was kept at ${result.keptWorktrees[0]}.`
          : `Deleted "${target.title}"${target.worktree ? ` and its worktree (branch ${target.worktree.branch} stays)` : ''}.`
      },
    }
  }
  // A helper finished (or needs the user): tell its lead with a message, which starts the
  // lead's next turn (or joins its current one). After maxAutoTurns of these in a row, reports
  // still arrive but wait for you.
  private async reportToLead(helper: Thread, status: 'completed' | 'failed' | 'waiting') {
    const lead = helper.parentId ? this.store.threads.get(helper.parentId) : undefined
    if (!lead) return
    const reply = [...helper.messages]
      .reverse()
      .find((message) => message.role === 'assistant' && message.text.trim())
    const answer =
      status === 'waiting'
        ? `It’s waiting for the user: ${helper.approvals[0]?.title ?? 'an approval'}. They can answer in that thread.`
        : status === 'failed'
          ? `It failed: ${helper.error ?? 'unknown error'}${reply ? `\n\nLast reply:\n${reply.text}` : ''}`
          : (reply?.text ?? '(It finished without a reply.)')
    const clipped = answer.length > 6_000 ? `${answer.slice(0, 6_000)}\n… (cut)` : answer
    const progress = helper.worktree ? await worktreeProgress(helper.worktree) : null
    const branch = helper.worktree
      ? `Branch ${helper.worktree.branch}` +
        (progress
          ? ` (${progress.commits} commit${progress.commits === 1 ? '' : 's'}, ${progress.changes} uncommitted file${progress.changes === 1 ? '' : 's'})`
          : '')
      : 'Works in the project folder'
    const headline = {
      completed: 'finished',
      failed: 'failed',
      waiting: 'is waiting for the user',
    }[status]
    const message: Message = {
      id: crypto.randomUUID(),
      role: 'user',
      text:
        `[Report from helper thread "${helper.title}" (id ${helper.id}, ${agentName(helper.provider)}): ${headline}. ${branch}.]` +
        `\n\n${clipped}`,
      createdAt: new Date().toISOString(),
      report: {
        threadId: helper.id,
        title: helper.title,
        status,
        ...(helper.worktree ? { branch: helper.worktree.branch } : {}),
        answer: clipped,
      },
    }
    await this.deliverReport(lead, message)
  }
  // A report (from a helper or a sub-agent) arrives in the lead like a message you'd send:
  // joining its running turn, or starting the next one, up to maxAutoTurns in a row.
  private async deliverReport(lead: Thread, message: Message) {
    const running = await this.windDown(lead.id)
    if (running) {
      await this.steer(lead, running, message, []).catch(() => {})
      return
    }
    lead.autoTurns = (lead.autoTurns ?? 0) + 1
    if (lead.autoTurns > maxAutoTurns) {
      // Held for you: it shows in the thread, and you decide what happens next.
      message.unsent = true
      lead.messages.push(message)
      lead.updatedAt = message.createdAt
      this.changed(lead.id)
      return
    }
    lead.messages.push(message)
    await this.startTurn(lead, message.text, [], message.id).catch(() => {
      message.unsent = true
      this.changed(lead.id)
    })
  }
  // Sub-agents (delegate_task, see delegations.ts): what a thread may do with its own.
  // A sub-agent's chosen model, effort, and tier, checked against the same list the composer's
  // picker shows (list_models). If the agent's CLI can't list its models, they're let through.
  private async checkDelegateSettings(
    provider: Provider,
    cwd: string,
    settings: { model: string; effort: string; serviceTier: string },
  ) {
    const models = await getModels(provider, cwd).catch(() => undefined)
    if (!models) return
    const label = agentLabel(provider)
    if (!settings.model) {
      if (settings.effort || settings.serviceTier)
        throw new ToolError(
          `Choose a model (see list_models) to set an effort level or service tier for ${label}.`,
        )
      return
    }
    if (!models.some((item) => item.id === settings.model))
      throw new ToolError(
        `"${settings.model}" isn’t one of ${label}’s models. Choose one of: ` +
          `${models.map((item) => item.id).join(', ')} (details in list_models).`,
      )
    try {
      checkEffort(models, settings)
    } catch {
      const model = models.find((item) => item.id === settings.model)!
      throw new ToolError(
        `${settings.model} supports efforts: ${model.efforts.join(', ') || 'none'}; ` +
          `service tiers: ${model.serviceTiers?.map((tier) => tier.id).join(', ') || 'none'}. ` +
          'Use one of those, or leave it out.',
      )
    }
  }
  private delegateControl(lead: Thread, run: Run, attach: (block: Block) => void): DelegateControl {
    const own = () => [...this.store.threads.values()].filter((item) => item.delegateOf === lead.id)
    const busy = (item: Thread) => isActive(item.status) || this.runs.has(item.id)
    const find = (reference: string) => {
      const id = threadIdFrom(reference)
      const found = id ? this.store.threads.get(id) : undefined
      if (!found || found.delegateOf !== lead.id)
        throw new ToolError('That isn’t one of your sub-agents (see list_delegations for ids).')
      return found
    }
    const refuse = (error: unknown): never => {
      throw new ToolError(error instanceof Error ? error.message : 'That didn’t work.')
    }
    return {
      start: async (input) => {
        if (lead.delegateOf) throw new ToolError('Sub-agents can’t start sub-agents of their own.')
        const wait = input.wait !== false
        const access = input.access ?? 'edit'
        const others = own().filter((item) => busy(item))
        // Files the running sub-agents have changed, for the new one to stay clear of.
        const busyFiles = [
          ...new Set(
            others.flatMap((item) => findDelegationCard(lead.messages, item.id)?.block.files ?? []),
          ),
        ]
        const folder = workdir(lead)
        let delegate: Thread
        if (input.continue) {
          delegate = find(input.continue)
          if (busy(delegate))
            throw new ToolError(
              `"${delegate.title}" is still working. Wait for it to report back, or stop it first.`,
            )
        } else {
          if (others.length >= maxRunningDelegates)
            throw new ToolError(
              `${maxRunningDelegates} sub-agents are already running. Wait for one to finish, or stop one.`,
            )
          const provider = input.agent ?? lead.provider
          // The same agent keeps this thread's model and effort; the other agent gets your last
          // choices for it (or its defaults). A model given here wins.
          const remembered = this.ui.settings.agent?.settings?.[provider]
          const base =
            provider === lead.provider
              ? { model: lead.model, effort: lead.effort, serviceTier: lead.serviceTier ?? '' }
              : {
                  model: remembered?.model ?? '',
                  effort: remembered?.effort ?? '',
                  serviceTier: remembered?.serviceTier ?? '',
                }
          // An effort or tier given alone tunes the model it would get anyway.
          const settings = input.model
            ? {
                model: input.model,
                effort: input.effort ?? '',
                serviceTier: input.serviceTier ?? '',
              }
            : input.effort || input.serviceTier
              ? {
                  model: base.model,
                  effort: input.effort ?? base.effort,
                  serviceTier: input.serviceTier ?? base.serviceTier,
                }
              : base
          if (input.model || input.effort || input.serviceTier)
            await this.checkDelegateSettings(provider, lead.cwd, settings)
          delegate = await this.create({
            provider,
            cwd: lead.cwd,
            model: settings.model,
            effort: settings.effort,
            ...(settings.serviceTier ? { serviceTier: settings.serviceTier } : {}),
            permissionMode: lead.permissionMode,
          }).catch(refuse)
          delegate.delegateOf = lead.id
          delegate.workIn = folder
          delete delegate.chat
          delegate.title = input.title || input.task.replace(/\s+/g, ' ').slice(0, 60)
          delegate.titleSource = 'custom'
        }
        delegate.delegate = { access, background: !wait }
        const now = new Date().toISOString()
        const card: DelegationBlock = {
          type: 'delegation',
          id: delegate.id,
          title: delegate.title,
          agent: delegate.provider,
          access,
          background: !wait,
          status: 'running',
          startedAt: now,
        }
        attach(card)
        const recap = input.continue || input.context === 'none' ? '' : conversationRecap(lead)
        const text = input.continue
          ? input.task
          : delegationBrief({ lead, task: input.task, access, folder, recap, busyFiles })
        const finished = wait
          ? new Promise<void>((resolve) => this.delegateWaits.set(delegate.id, resolve))
          : undefined
        // The folder before it starts, to find the files it changed (shell commands too).
        const baseline = folderState(folder)
        this.delegateBaselines.set(delegate.id, baseline)
        await baseline
        try {
          await this.send(delegate.id, { text })
        } catch (error) {
          this.delegateWaits.delete(delegate.id)
          replaceDelegationCard(lead.messages, {
            ...card,
            status: 'failed',
            error: error instanceof Error ? error.message : 'It couldn’t start.',
            endedAt: new Date().toISOString(),
          })
          if (!input.continue) await this.remove(delegate.id).catch(() => {})
          this.changed(lead.id)
          refuse(error)
        }
        if (!finished)
          return (
            `Started sub-agent "${delegate.title}" (id ${delegate.id}) on ${agentLabel(delegate.provider)} ` +
            'in the background. It reports back here when it finishes; keep working or end your turn.'
          )
        // Stopping this turn stops the sub-agent it waits on.
        const stopIt = () => void this.stop(delegate.id).catch(() => {})
        run.controller.signal.addEventListener('abort', stopIt, { once: true })
        // Stopped while the sub-agent was starting: the abort event has already fired.
        if (run.controller.signal.aborted) stopIt()
        await finished
        run.controller.signal.removeEventListener('abort', stopIt)
        const final = findDelegationCard(lead.messages, delegate.id)?.block
        return final ? delegationResult(delegate, final).text : 'The sub-agent ended.'
      },
      list: () => {
        const all = own()
        if (!all.length) return 'No sub-agents yet (delegate_task starts one).'
        return all
          .map((item) => {
            const card = findDelegationCard(lead.messages, item.id)?.block
            const status = busy(item)
              ? item.status === 'waiting'
                ? 'waiting for the user'
                : 'working'
              : (card?.status ?? item.status)
            const reply = lastReply(item)
            return [
              `- "${item.title}" (id ${item.id}) · ${agentLabel(item.provider)} · ${status}`,
              card?.files?.length ? `\n  Changed: ${card.files.join(', ')}` : '',
              reply ? `\n  Latest reply: ${reply.replace(/\s+/g, ' ').slice(0, 300)}` : '',
            ].join('')
          })
          .join('\n')
      },
      stop: async (reference) => {
        const target = find(reference)
        if (!busy(target)) return `"${target.title}" isn’t running.`
        await this.stop(target.id).catch(refuse)
        return `Stopped "${target.title}". Files it changed stay changed.`
      },
    }
  }
  // Brings a sub-agent's card in its lead up to date with the sub-agent's thread.
  private syncDelegation(delegate: Thread) {
    const lead = delegate.delegateOf ? this.store.threads.get(delegate.delegateOf) : undefined
    const found = lead && findDelegationCard(lead.messages, delegate.id)
    if (!lead || !found) return undefined
    // Files another running sub-agent of the same lead also changed.
    const otherFiles = new Set(
      [...this.store.threads.values()]
        .filter(
          (item) =>
            item.delegateOf === lead.id &&
            item.id !== delegate.id &&
            (isActive(item.status) || this.runs.has(item.id)),
        )
        .flatMap((item) => findDelegationCard(lead.messages, item.id)?.block.files ?? []),
    )
    const next = delegationCard(
      delegate,
      found.block,
      (files) => files.filter((file) => otherFiles.has(file)),
      new Date().toISOString(),
    )
    replaceDelegationCard(lead.messages, next)
    return next
  }
  // A sub-agent's run ended: settle its card, then wake whoever waits for it (the lead's
  // delegate_task call), or tell the lead with a report for a background one. A stop isn't
  // reported (you or the lead did it).
  private async delegationEnded(delegate: Thread) {
    // Files changed in the folder while it ran, beyond its Edit/Write steps.
    const baseline = this.delegateBaselines.get(delegate.id)
    this.delegateBaselines.delete(delegate.id)
    const lead = delegate.delegateOf ? this.store.threads.get(delegate.delegateOf) : undefined
    const found = lead && findDelegationCard(lead.messages, delegate.id)
    if (baseline && found) {
      // Alone: waited for by its lead, with no other sub-agent of the lead running meanwhile.
      const start = found.block.startedAt
      const others = lead.messages.flatMap((message) =>
        (message.blocks ?? []).filter(
          (block): block is DelegationBlock =>
            block.type === 'delegation' &&
            block.id !== delegate.id &&
            (!block.endedAt || block.endedAt > start),
        ),
      )
      const alone = !delegate.delegate?.background && !others.length
      const changed = ownChanges(
        changedBetween(await baseline, await folderState(workdir(delegate))),
        delegate.activities,
        alone,
      )
      if (changed.length)
        replaceDelegationCard(lead.messages, {
          ...found.block,
          files: [...new Set([...(found.block.files ?? []), ...changed])],
        })
    }
    const card = this.syncDelegation(delegate)
    this.changed(delegate.delegateOf ? [delegate.id, delegate.delegateOf] : delegate.id)
    const waiter = this.delegateWaits.get(delegate.id)
    if (waiter) {
      this.delegateWaits.delete(delegate.id)
      waiter()
      return
    }
    if (card && delegate.delegate?.background && card.status !== 'stopped')
      await this.reportDelegation(delegate, card)
  }
  // A background sub-agent needs the user: its lead hears about it too.
  private async delegationWaiting(delegate: Thread) {
    const card = this.syncDelegation(delegate)
    if (card && delegate.delegate?.background) await this.reportDelegation(delegate, card)
  }
  private async reportDelegation(delegate: Thread, card: DelegationBlock) {
    const lead = delegate.delegateOf ? this.store.threads.get(delegate.delegateOf) : undefined
    if (!lead) return
    const result = delegationResult(delegate, card)
    const status =
      card.status === 'waiting' ? 'waiting' : card.status === 'failed' ? 'failed' : 'completed'
    await this.deliverReport(lead, {
      id: crypto.randomUUID(),
      role: 'user',
      text: result.report,
      createdAt: new Date().toISOString(),
      report: {
        delegate: true,
        threadId: delegate.id,
        title: delegate.title,
        status,
        answer:
          result.details.length > 6_000
            ? `${result.details.slice(0, 6_000)}\n… (cut)`
            : result.details || '(No reply.)',
      },
    })
  }
  // read_thread: another thread, for an agent to pick up from. Only a thread whose link or id
  // appears in the user's own messages in this thread, so an agent can't browse conversations
  // on its own (or be steered into it by a page or file it read). Any project.
  readSharedThread(current: Thread, reference: string, before?: number) {
    const id = threadIdFrom(reference)
    if (!id)
      throw new ToolError('Pass the thread’s link or id (from its right-click menu → Copy link).')
    // Its own thread too: after switching agents, the turns its recap left out.
    // A lead may read its helpers, and a helper its lead, without the link being shared.
    const family =
      id === current.id ||
      this.store.threads.get(id)?.parentId === current.id ||
      current.parentId === id ||
      this.store.threads.get(id)?.delegateOf === current.id ||
      current.delegateOf === id
    const shared =
      family ||
      current.messages.some(
        (message) => message.role === 'user' && message.text.toLowerCase().includes(id),
      )
    if (!shared)
      throw new ToolError(
        'Only threads the user shared in this conversation can be read: ask them to paste its link.',
      )
    const thread = this.store.threads.get(id)
    if (!thread) throw new ToolError('That thread doesn’t exist any more.')
    const project = this.projectStore.projects.get(thread.cwd)
    return describeThread(
      thread,
      projectLabel(thread.cwd, project?.name),
      before,
      thread.id === current.id,
    )
  }
  // Stop shows right away, like Claude Desktop: the thread is marked stopped and every tab is
  // told at once, while the agent finishes exiting in the background (Claude ends the turn
  // cleanly, see providers/claude.ts). Anything that needs the run gone waits for that first
  // (windDown).
  async stop(id: string) {
    const thread = this.get(id)
    const run = this.runs.get(id)
    if (run && !run.controller.signal.aborted) {
      run.controller.abort()
      // The run's end, saving included (it leaves `runs` before it saves).
      const ending: Promise<void> = run.done
        .catch(() => {})
        .then(() => {
          if (this.winding.get(id) === ending) this.winding.delete(id)
        })
      this.winding.set(id, ending)
      for (const resolve of run.approvals.values()) resolve(false)
      run.approvals.clear()
      thread.status = 'interrupted'
      thread.approvals = []
      thread.background = undefined
      thread.activities = thread.activities.map((activity) =>
        activity.status === 'running' ? { ...activity, status: 'failed' } : activity,
      )
      thread.completedAt = new Date().toISOString()
      thread.updatedAt = thread.completedAt
      // Messages queued during the turn stay, but never go out: stop means stop.
      for (const item of run.queued) {
        const message = thread.messages.find((entry) => entry.id === item.messageId)
        if (!message) continue
        delete message.queued
        message.unsent = true
      }
      run.queued = []
      this.notify()
    }
    return { ok: true }
  }
  // After a planned restart (restart-resume.ts): each turn the restart cut off continues in the
  // same agent session, with a note that tells the agent what happened. After a crash, or
  // `t3mini stop` and start, they stay stopped.
  async resumeAfterRestart(dataDir: string) {
    const cutOff = [...this.store.cutOff]
    this.store.cutOff.clear()
    const planned = await takePlannedRestart(dataDir)
    for (const [id, status] of cutOff) {
      const thread = this.store.threads.get(id)
      if (!thread || isActive(thread.status) || this.runs.has(id)) continue
      if (!planned || !shouldResume(thread, status)) {
        if (thread.resumedAfterRestart) {
          delete thread.resumedAfterRestart
          this.changed(id)
        }
        continue
      }
      thread.resumedAfterRestart = true
      const error = thread.error
      thread.error = undefined
      const message: Message = {
        id: crypto.randomUUID(),
        role: 'user',
        text: resumeNote,
        createdAt: new Date().toISOString(),
        resumed: true,
      }
      thread.messages.push(message)
      thread.updatedAt = message.createdAt
      await this.startTurn(thread, message.text, [], message.id).catch(() => {
        // Couldn't start (the agent's CLI is missing, say): stays stopped, as before.
        thread.messages = thread.messages.filter((item) => item !== message)
        thread.error = error
        thread.status = 'interrupted'
        this.changed(id)
      })
    }
  }
  // A stopped run that's still exiting: wait for it to finish, so what comes next (a new turn,
  // an edit, a delete) never overlaps it. Returns the run still going, if any.
  async windDown(id: string) {
    for (let ending = this.winding.get(id); ending; ending = this.winding.get(id)) await ending
    let run = this.runs.get(id)
    while (run?.controller.signal.aborted) {
      await run.done.catch(() => {})
      run = this.runs.get(id)
    }
    return run
  }
  async close() {
    this.pendingFilters.clear()
    await Promise.all(
      [...this.runs.entries()].map(async ([id, run]) => {
        await this.stop(id)
        await run.done.catch(() => {})
      }),
    )
    await this.processes.stopAll()
    await this.browsers.closeAll()
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    await this.store.save()
  }
  // The current git branch of a thread's project folder, or null when it isn't a git repo,
  // plus a GitHub link when the remote is on GitHub. Runs git directly (no shell) and only in
  // the thread's own folder.
  // Unusual words from the agent's last two replies, to help dictation spell them (see
  // keyterms.ts for what is and isn't sent). Unknown threads simply get none.
  async dictationKeyterms(id: string) {
    // A machine's thread (the iPhone app's hub): its replies, fetched from the machine.
    const thread = parseHubId(id) ? await this.hub?.load(id) : this.store.threads.get(id)
    const replies = (thread?.messages ?? [])
      .filter((message) => message.role === 'assistant' && message.text)
      .slice(-2)
      .map((message) => message.text)
    return replies.length ? extractKeyterms(replies, await commonWords()) : []
  }
  async gitInfo(id: string): Promise<GitInfo> {
    const cwd = workdir(this.get(id))
    const git = async (args: string[]) =>
      (await exec('git', ['-C', cwd, ...args], { timeout: 3_000 })).stdout.trim()
    const optional = (args: string[]) => git(args).catch(() => '')
    let branch: string
    let detached = false
    try {
      branch = await git(['symbolic-ref', '--quiet', '--short', 'HEAD'])
    } catch {
      // Not on a branch: either a detached HEAD or not a repository at all.
      try {
        branch = await git(['rev-parse', '--short', 'HEAD'])
        detached = true
      } catch {
        return { branch: null }
      }
    }
    if (!branch) return { branch: null }
    // Link to the branch on the remote it tracks; without one (or detached), the repository
    // on origin, since the branch may not exist on GitHub. Run config + origin lookup in parallel
    // to avoid 3 sequential git subprocesses on every thread open.
    const [upstream, mergeRaw, originUrl] = detached
      ? ['', '', await optional(['remote', 'get-url', 'origin'])]
      : await Promise.all([
          optional(['config', '--get', `branch.${branch}.remote`]),
          optional(['config', '--get', `branch.${branch}.merge`]),
          optional(['remote', 'get-url', 'origin']),
        ])
    const tracked = upstream && upstream !== '.'
    const remote = tracked ? upstream : 'origin'
    const merge = tracked ? mergeRaw : ''
    const remoteUrl = remote.startsWith('-')
      ? ''
      : remote === 'origin'
        ? originUrl
        : await optional(['remote', 'get-url', remote])
    const repo = remoteUrl ? githubRepoUrl(remoteUrl) : null
    const url =
      repo && merge.startsWith('refs/heads/')
        ? githubBranchUrl(repo, merge.slice('refs/heads/'.length))
        : repo
    return { branch, ...(detached ? { detached } : {}), ...(url ? { url } : {}) }
  }
  // The open pull request for the thread's branch, if it has one on GitHub: found by matching the
  // branch's pushed commit against GitHub's refs/pull/<n>/head refs, keeping only PRs that still
  // have a refs/pull/<n>/merge ref (open ones; see pullRequestFor), through `git ls-remote` with
  // your normal git login (no gh CLI, no token). Kept separate from gitInfo because it's a network
  // call; the ref list is fetched at most once a minute per repository.
  private pullRefs = new Map<string, { at: number; refs: Promise<string> }>()
  async pullRequest(id: string): Promise<PullRequest | null> {
    const cwd = workdir(this.get(id))
    const git = async (args: string[], timeout = 3_000) =>
      (
        await exec('git', ['-C', cwd, ...args], {
          timeout,
          maxBuffer: 16 * 1024 * 1024,
          // Never wait on a password or passphrase prompt.
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
        })
      ).stdout.trim()
    try {
      const branch = await git(['symbolic-ref', '--quiet', '--short', 'HEAD'])
      const remote = await git(['config', '--get', `branch.${branch}.remote`])
      if (!remote || remote === '.' || remote.startsWith('-')) return null
      // The URL as configured (get-url would apply insteadOf rewrites).
      const repo = githubRepoUrl(await git(['config', '--get', `remote.${remote}.url`]))
      if (!repo) return null
      // Not the default branch: after a fast-forward or rebase merge, main's tip can be an old
      // pull request's head, which isn't main's pull request.
      const upstream = await git(['rev-parse', '--abbrev-ref', '@{upstream}'])
      const defaultBranch = await git([
        'symbolic-ref',
        '--quiet',
        '--short',
        `refs/remotes/${remote}/HEAD`,
      ]).catch(() => '')
      if (upstream === defaultBranch) return null
      // The branch's commit as last pushed (its remote-tracking ref).
      const sha = await git(['rev-parse', '--verify', '--quiet', '@{upstream}'])
      const key = `${cwd}\n${remote}`
      let cached = this.pullRefs.get(key)
      if (!cached || Date.now() - cached.at > 60_000) {
        const refs = git(['ls-remote', remote, 'refs/pull/*'], 10_000)
        cached = { at: Date.now(), refs }
        this.pullRefs.set(key, cached)
        refs.catch(() => this.pullRefs.delete(key))
      }
      const number = pullRequestFor(await cached.refs, sha)
      return number ? { number, url: githubPullUrl(repo, number) } : null
    } catch {
      return null
    }
  }
  // Uncommitted changes in a thread's project: tracked files against HEAD plus new untracked
  // files. git runs without a shell, in the thread's own folder, with output caps.
  async diff(id: string): Promise<DiffResult> {
    const cwd = workdir(this.get(id))
    const git = (args: string[], maxBuffer = 8 * 1024 * 1024) =>
      exec('git', args, { cwd, timeout: 10_000, maxBuffer })
    try {
      await git(['rev-parse', '--is-inside-work-tree'])
    } catch {
      return { repo: false, files: [], truncated: false, totalFiles: 0 }
    }
    // A repository with no commits yet diffs against the empty tree.
    const base = await git(['rev-parse', '--verify', '--quiet', 'HEAD'])
      .then(() => 'HEAD')
      .catch(() => '4b825dc642cb6eb9a060e54bf8d69288fbee4904')
    const diffArgs = ['--no-color', '--no-ext-diff', '--no-textconv', '--find-renames']
    // List changed files first (cheap), then diff only the first maxDiffFiles of them, so a huge
    // refactor never sends thousands of file diffs to the browser.
    const { stdout: numstat } = await git(['diff', '--numstat', '-z', '--find-renames', base, '--'])
    const tracked: string[][] = []
    const entries = numstat.split('\0')
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index]!
      if (!entry) continue
      const path = entry.split('\t')[2]
      // Renames are "adds\tdels\t" followed by the old and new paths as separate entries.
      if (path) tracked.push([path])
      else tracked.push([entries[++index]!, entries[++index]!].filter(Boolean))
    }
    const { stdout: untrackedOutput } = await git([
      'ls-files',
      '--others',
      '--exclude-standard',
      '-z',
    ])
    const untracked = untrackedOutput.split('\0').filter(Boolean)
    const totalFiles = tracked.length + untracked.length
    const shownTracked = tracked.slice(0, maxDiffFiles)
    const shownUntracked = untracked.slice(0, Math.max(0, maxDiffFiles - shownTracked.length))
    let truncated = shownTracked.length + shownUntracked.length < totalFiles
    const files: DiffFile[] = []
    if (shownTracked.length) {
      let output = ''
      try {
        output = (await git(['diff', ...diffArgs, base, '--', ...shownTracked.flat()])).stdout
      } catch (error) {
        // Over the buffer cap: show what fit and say the rest was cut.
        const partial = (error as { stdout?: string }).stdout
        if (!partial) throw new HttpError(500, 'Could not read changes from git.')
        output = partial
        truncated = true
      }
      files.push(...parseDiff(output))
    }
    // A new file's diff is every line added, so build it from the file itself (in parallel,
    // no git process per file).
    files.push(
      ...(await Promise.all(
        shownUntracked.map(async (path): Promise<DiffFile> => {
          const added = { path, status: 'added' as const, deletions: 0 }
          try {
            const info = await stat(join(cwd, path))
            if (!info.isFile() || info.size > 512 * 1024)
              return { ...added, additions: 0, binary: true, hunks: [] }
            const bytes = await readFile(join(cwd, path))
            // A NUL byte early on means binary, the same check git uses.
            if (bytes.subarray(0, 8000).includes(0))
              return { ...added, additions: 0, binary: true, hunks: [] }
            const lines = bytes.toString('utf8').split('\n')
            if (lines.at(-1) === '') lines.pop()
            return {
              ...added,
              additions: lines.length,
              binary: false,
              hunks: lines.length
                ? [
                    {
                      header: `@@ -0,0 +1,${lines.length} @@`,
                      lines: lines.map((text, index) => ({
                        type: 'add' as const,
                        new: index + 1,
                        text: text.replace(/\r$/, ''),
                      })),
                    },
                  ]
                : [],
            }
          } catch {
            return { ...added, additions: 0, binary: true, hunks: [] }
          }
        }),
      )),
    )
    // One huge file (a lockfile, generated code) shouldn't freeze the panel: keep its counts,
    // drop its lines.
    for (const file of files)
      if (file.hunks.reduce((sum, hunk) => sum + hunk.lines.length, 0) > maxDiffLines) {
        file.hunks = []
        file.tooLarge = true
      }
    return { repo: true, files, truncated, totalFiles }
  }
  // A cheap fingerprint of the project's uncommitted state, so the client can poll often and
  // fetch the full diff only when something changed. Covers edits to already-modified files
  // (mtime/size), new or deleted files (status), and commits (HEAD).
  async diffVersion(id: string): Promise<{ version: string | null }> {
    const cwd = workdir(this.get(id))
    const git = (args: string[]) =>
      // Polled every 2 s: GIT_OPTIONAL_LOCKS=0 keeps status from taking index.lock to refresh the
      // index, which would make the agent's own git commands fail with "index.lock exists".
      exec('git', args, {
        cwd,
        timeout: 5_000,
        maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      })
    try {
      const [{ stdout: status }, head] = await Promise.all([
        git(['status', '--porcelain=v1', '-z', '--untracked-files=all']),
        git(['rev-parse', '--verify', '--quiet', 'HEAD']).then(
          (result) => result.stdout.trim(),
          () => '',
        ),
      ])
      const hash = createHash('sha1').update(head).update('\0').update(status)
      // Entries are "XY path"; renames add the original path as a separate entry.
      const paths = status
        .split('\0')
        .filter((entry) => entry.length > 3 && entry[2] === ' ')
        .map((entry) => entry.slice(3))
        .slice(0, 2000)
      const stats = await Promise.all(
        paths.map((path) =>
          stat(join(cwd, path)).then(
            (info) => `${path}:${info.mtimeMs}:${info.size}`,
            () => `${path}:gone`,
          ),
        ),
      )
      for (const line of stats) hash.update(line).update('\0')
      return { version: hash.digest('hex') }
    } catch {
      return { version: null }
    }
  }
  // Opens the thread's own project folder in VS Code (never a client-supplied path).
  async openInEditor(id: string) {
    const cwd = workdir(this.get(id))
    try {
      if (!(await stat(cwd)).isDirectory()) throw new Error()
    } catch {
      throw new HttpError(400, 'This project folder no longer exists.')
    }
    try {
      await openInVSCode(cwd)
    } catch {
      throw new HttpError(500, 'Could not open VS Code. Check that it is installed.')
    }
    return { ok: true }
  }
  async rename(id: string, input: unknown) {
    const { title } = z.object({ title: z.string().trim().min(1).max(120) }).parse(input)
    const thread = this.get(id)
    const previous = { title: thread.title, titleSource: thread.titleSource }
    // Renaming only touches the label, so it is allowed while the agent works. A name you (or
    // the agent) chose is never replaced by an automatic title.
    thread.title = title
    thread.titleSource = 'custom'
    try {
      await this.store.save(thread.id)
    } catch {
      Object.assign(thread, previous)
      throw new HttpError(500, 'Could not rename the thread.')
    }
    this.notify()
    return thread
  }
  async remove(id: string) {
    const thread = this.get(id)
    if (isActive(thread.status) || (await this.windDown(id)) || this.settingsUpdates.has(id))
      throw new HttpError(409, 'Stop the agent before deleting this thread.')
    // Its sub-agents go with it (stopped first; files they changed stay).
    const delegates = [...this.store.threads.values()].filter((item) => item.delegateOf === id)
    for (const item of delegates)
      if (isActive(item.status) || this.runs.has(item.id)) await this.stop(item.id).catch(() => {})
    await Promise.all(delegates.map((item) => this.windDown(item.id)))
    for (const item of delegates) {
      this.store.threads.delete(item.id)
      void this.browsers.close(item.id)
    }
    this.store.threads.delete(id)
    try {
      await this.store.save([id, ...delegates.map((item) => item.id)])
    } catch {
      this.store.threads.set(id, thread)
      throw new HttpError(500, 'Could not delete the thread.')
    }
    await this.keepProjectPlace(thread)
    void this.browsers.close(id)
    this.notify()
    const kept = await this.cleanUpWorktrees([thread])
    return { ok: true, ...(kept.length ? { keptWorktrees: kept } : {}) }
  }
}
// The Live Activities store, reading threads from this service.
export function activitiesFor(service: AgentService) {
  return activitiesIn(
    dirname(service.store.path),
    (id) => {
      // A machine's thread: its latest whole copy, kept current by the hub watch.
      if (parseHubId(id)) return service.hub?.thread(id)
      try {
        return service.get(id)
      } catch {
        return undefined
      }
    },
    (id) => {
      // Not fetched yet (e.g. just restarted): fetch it, and keep its activity meanwhile.
      if (!parseHubId(id) || !service.hub) return false
      void service.hub.load(id)
      return true
    },
  )
}
const globals = globalThis as typeof globalThis & { t3MiniService?: Promise<AgentService> }
export function getService() {
  return (globals.t3MiniService ??= (async () => {
    const store = new ThreadStore(defaultStorePath())
    await store.load()
    const service = new AgentService(store, undefined, undefined, undefined, undefined, titleWriter)
    await service.projectStore.load()
    await service.ui.load()
    await service.browserStats.load()
    // Load the agents' model lists and CLI health now, so initial load and new threads don't wait.
    warmModels()
    service.warmEnvironment()
    // Push notifications (push.ts): watch for finished, failed, and waiting threads from the start,
    // so they're sent even when no window is open.
    const push = pushIn(dirname(store.path))
    // Phones only while you're away from the Mac (Settings → Notifications → Phone
    // notifications): at the Mac means keyboard or mouse used lately, screen unlocked, and the
    // tab that notifies is on this Mac with desktop notifications on.
    const away = new AwayPush({
      push,
      atDesk: async (thread) => {
        if (service.tabs.deskNotifies() && (await atMac())) return true
        // A machine's thread: also quiet while you're at that machine (it shows it there).
        const machine = parseHubId(thread)?.machine
        return machine ? hub.machineAtDesk(machine) : false
      },
      mode: () => (service.ui.settings.phonePush === 'always' ? 'always' : 'away'),
    })
    watchThreads(
      {
        subscribe: (listener) => service.subscribe(listener),
        list: () => service.list(),
        isWatching: (id) => service.tabs.isWatching(id),
        pushInUse: () => service.tabs.pushInUse(),
        projectName: (cwd) => {
          const project = service.projects().find((item) => item.path === cwd)
          return project?.name || basename(cwd)
        },
      },
      push,
      undefined,
      away,
    )
    // Live Activities on the iPhone app's lock screen (live-activities.ts): kept current too.
    watchActivities(service, activitiesFor(service))
    // Other machines (hub-watch.ts): this server follows each one's threads, so they get the same
    // push notifications, Live Activities, and read marks as this computer's own.
    const hub = getHubWatch(getMachines(join(dirname(store.path), 'machines.json')))
    service.hub = hub
    hub.start()
    watchThreads(
      {
        subscribe: (listener) => hub.subscribe(listener),
        list: () => hub.list(),
        isWatching: (id) => service.tabs.isWatching(id),
        pushInUse: () => service.tabs.pushInUse(),
        projectName: (cwd) => hub.projectName(cwd),
        // Finished while you were looking at it here: read on the machine too.
        watched: (event) => {
          if (event.kind !== 'waiting') void hub.markRead(event.thread.id)
        },
      },
      push,
      undefined,
      away,
    )
    watchActivities(hub, activitiesFor(service))
    // Agents cut off by `t3mini restart` (a reinstall or update too) carry on.
    void service.resumeAfterRestart(dirname(store.path)).catch(() => {})
    return service
  })())
}
