import type { PermissionMode } from './agent-settings'
import type { Block } from './blocks'

export type Provider = 'codex' | 'claude'
export type Status =
  'idle' | 'starting' | 'working' | 'waiting' | 'completed' | 'interrupted' | 'failed'
// An image sent with a message; served back for previews at /api/uploads/<id>.
export type Attachment = { id: string; name: string; mimeType: string }
export type Message = {
  id: string
  role: 'user' | 'assistant'
  text: string
  createdAt: string
  attachments?: Attachment[]
  // Content added by tools during the reply (images now; charts and more later).
  blocks?: Block[]
  // Sent while the agent was working and waiting to go out as the next turn.
  queued?: boolean
  // Queued, but the turn was stopped before it could be sent.
  unsent?: boolean
  // Set on a message that started a turn: how to take that turn back out of the agent's
  // memory, so the message can be edited and resent after a stop or failure.
  turn?: TurnCheckpoint
  // Set on a message that started a turn: the agent's to-do checklist as that turn left it, so
  // the turn keeps its own list once a later turn starts another.
  todos?: Todo[]
  // An edit that couldn't rewind the agent, so it went out as a follow-up instead.
  rewindFailed?: boolean
  // Sent while the agent was waiting on its question, so it answered that question.
  answered?: boolean
  // A report from a helper thread to its lead (see server/orchestration): sent as a message so
  // the lead's agent reads it, shown as a card. The text holds the full report for the agent.
  report?: HelperReport
  // Sent by t3 mini after a planned restart cut the turn off, so the agent continues
  // (server/restart-resume.ts). Shown as a small note, not as your message.
  resumed?: boolean
  // Set on a message that started a turn: the agent that ran it (a thread can switch agents),
  // and the recap it was sent first when it took over (see Thread.handoff).
  provider?: Provider
  handoff?: { after?: string }
  // The agent's reply when it finished responding (Claude's result). A turn can have more than
  // one: Claude answers, then wakes up again when background work it left running finishes and
  // adds a follow-up. Every such reply stays in view when the turn folds, not just the last.
  endsReply?: boolean
}
export type HelperReport = {
  // From a sub-agent (delegate_task) rather than a helper thread.
  delegate?: boolean
  threadId: string
  title: string
  status: 'completed' | 'failed' | 'waiting'
  branch?: string
  // The helper's final answer (or what it's waiting on), shortened.
  answer: string
}
export type ParkedSession = { id: string; claudeEntry?: string; seen?: string }
export type TurnCheckpoint = {
  // Claude: the turn was the session's first (an edit starts a new session), or the last
  // conversation entry before it (resumeSessionAt) and this prompt's id (resumeDropsTurn).
  fresh?: boolean
  claudeResumeAt?: string
  claudePrompt?: string
  // Codex: the turn's id (thread/revert drops it and everything after).
  codexTurn?: string
}
export type Activity = {
  id: string
  // Short verb or tool name, e.g. "Run", "Read", "Edit".
  label: string
  // One line: the command, path, or query.
  summary?: string
  // A plain-English headline when the agent gave one (Claude's description of a command),
  // shown instead of the label and summary.
  title?: string
  // When the step started (steps saved before this was added have none), to place it among
  // the agent's messages and time it.
  startedAt?: string
  // A to-do list update: drawn as the checklist card instead of a step.
  todo?: boolean
  // A browser tool step (browser_*): shown with a globe.
  browser?: boolean
  // The agent compacting the conversation (its context got long): shown as a divider with how
  // much it shrank. Token counts and timing when the agent reports them (Claude does).
  compact?: {
    trigger?: 'auto' | 'manual'
    before?: number
    after?: number
    ms?: number
    error?: string
  }
  // Full input for the expanded view (whole command, edit preview, arguments).
  detail?: string
  // What the step returned, trimmed.
  output?: string
  status: 'running' | 'completed' | 'failed'
  // The subagent that took this step (its task description); absent for the main agent.
  agent?: string
}
// One item of the agent's to-do checklist. activeText is the "-ing" form shown while it's the
// current item ("Running tests").
export type TodoStatus = 'pending' | 'in_progress' | 'completed'
export type Todo = { id: string; text: string; activeText?: string; status: TodoStatus }
// A multiple-choice question from the agent (Claude's AskUserQuestion).
export type QuestionOption = { label: string; description?: string }
export type Question = {
  question: string
  // A short tag, e.g. "Auth method".
  header?: string
  multiSelect?: boolean
  options: QuestionOption[]
}
// Something the agent is waiting on: a yes/no permission, or (with `questions`) answers.
export type Approval = {
  id: string
  title: string
  detail: string
  questions?: Question[]
  // request_secret: which variable, why, and the env file it goes to. Never the value.
  secret?: { name: string; reason: string; file: string }
}
// A task the agent left running in the background (e.g. a subagent), while the turn is open.
export type BackgroundTask = { id: string; description: string }
// A thread's own git worktree (see server/worktrees.ts): a second checkout of the project on
// its own branch, created on the first message.
export type ThreadWorktree = {
  // The worktree's top folder (under ~/.t3-mini/worktrees).
  path: string
  branch: string
  // The commit it started from.
  base: string
  // The project's repository (the main checkout).
  repo: string
  // Where the project folder is inside the repository, when it isn't the top.
  subdir?: string
  // How long creating it took, how many .worktreeinclude files were copied, and which listed
  // folders were cloned whole (e.g. "node_modules/").
  setupMs: number
  copied?: number
  cloned?: string[]
}
export type Thread = {
  id: string
  // In the hub only (the browser): the name of the machine this thread lives on (src/hub.ts).
  machine?: string
  title: string
  provider: Provider
  // The project folder: what the sidebar groups by. A worktree thread works in its worktree.
  cwd: string
  // A thread without a project (server/chats.ts): cwd is the chats folder ("No project") and
  // it works in chatFolder, its own folder made on the first message.
  chat?: boolean
  chatFolder?: string
  // Run in a worktree (chosen before the first message, created on the first send).
  useWorktree?: boolean
  // A helper thread: the lead thread that started it (start_thread), which it reports back to.
  parentId?: string
  // A sub-agent (delegate_task): the thread it works for. It isn't listed in the sidebar, works
  // in its lead's folder (workIn, never its own worktree or chat folder), and its progress shows
  // on a card in the lead (server/delegations.ts).
  delegateOf?: string
  workIn?: string
  delegate?: { access: 'read-only' | 'edit'; background: boolean }
  // Lead threads: turns started by helper reports since your last message (capped, so reports
  // and replies can't loop forever).
  autoTurns?: number
  // Its running turn was continued after a planned restart; cleared when a turn ends. A turn is
  // continued only once (server/restart-resume.ts).
  resumedAfterRestart?: boolean
  worktree?: ThreadWorktree
  model: string
  effort: string
  permissionMode: PermissionMode
  serviceTier?: string
  status: Status
  createdAt: string
  updatedAt: string
  startedAt?: string
  completedAt?: string
  sessionId?: string
  messages: Message[]
  activities: Activity[]
  approvals: Approval[]
  error?: string
  // Claude: the session's latest conversation entry, where a later rewind can resume from.
  claudeEntry?: string
  // A turn to drop from the agent's memory before the next run (set by an edit).
  rewind?: TurnCheckpoint
  // Switching agents mid-thread: the other agent's session, parked until it's picked again,
  // with the last message it had seen.
  sessions?: Partial<Record<Provider, ParkedSession>>
  // After a switch: the agent hasn't seen the messages after this one (all of them when
  // `after` is absent), so its next turn starts with a recap of them (server/handoff.ts).
  handoff?: { after?: string }
  // Background tasks still running in the current turn.
  background?: BackgroundTask[]
  // The agent's latest to-do checklist (kept across turns: Claude's tasks live for the session).
  todos?: Todo[]
  // Finished or failed while nobody was looking at it (cleared when opened anywhere).
  unread?: boolean
  // Where the title came from: your first message (replaced by an AI title once there is one),
  // an AI, or a rename by you or the agent (never replaced automatically).
  titleSource?: 'message' | 'ai' | 'custom'
}
export type ThreadSummary = Pick<
  Thread,
  'id' | 'title' | 'provider' | 'cwd' | 'status' | 'updatedAt'
> & {
  // In the hub only: the machine this thread lives on (src/hub.ts).
  machine?: string
  // When you last sent a message (or created the thread). The sidebar sorts by this, so
  // streaming agents don't keep reshuffling the list.
  lastMessageAt: string
  // Latest sent user message, shortened for the sidebar.
  preview?: string
  // While waiting: on a yes/no approval, or on answers to the agent's question.
  waitingFor?: 'approval' | 'question' | 'secret'
  // A worktree thread: its branch.
  worktreeBranch?: string
  // A helper thread: its lead.
  parentId?: string
  // A thread without a project (its own folder under "No project").
  chat?: boolean
  // Finished or failed while nobody was looking (shared by every browser and device).
  unread?: boolean
}
// A quick look at a thread for the sidebar's hover card: its settings, size, and the start and
// latest reply of the conversation (shortened).
export type ThreadGlance = Pick<
  Thread,
  | 'id'
  | 'title'
  | 'provider'
  | 'cwd'
  | 'model'
  | 'effort'
  | 'permissionMode'
  | 'serviceTier'
  | 'status'
  | 'createdAt'
  | 'updatedAt'
  | 'error'
> & {
  messageCount: number
  lastMessage?: string
  lastReply?: string
  // What it waits for, e.g. the approval's title.
  waitingOn?: string
}
// A thread's open browser page (the browser_* tools), for the composer's browser chip.
export type BrowserInfo = { threadId: string; url: string; title: string; tabs: number }
// A conversation that mentions what you searched for (command palette), with a short excerpt.
export type MessageMatch = {
  threadId: string
  // The message it was found in, so opening the result can scroll to it.
  messageId: string
  title: string
  cwd: string
  role: 'user' | 'assistant'
  snippet: string
}
// A project is a folder on this machine. Saved projects stay in the sidebar even without threads.
// name: shown instead of the folder name; renaming never touches the folder on disk.
// lastActiveAt: your latest message in a thread you've since deleted, so deleting threads
// doesn't move the project down the sidebar.
// avatar: how its sidebar avatar is picked (absent: its own icon if it has one, else its
// letter); image: an uploaded image's id, for avatar 'image'.
export type ProjectAvatarKind = 'letter' | 'image'
export type Project = {
  path: string
  addedAt: string
  name?: string
  lastActiveAt?: string
  avatar?: ProjectAvatarKind
  image?: string
}
export type ProjectSummary = {
  path: string
  name?: string
  // In the hub only: the machine this project is on (src/hub.ts).
  machine?: string
  lastActiveAt: string
  // When it was added (or, for a folder that only has threads, its first thread): the
  // sidebar keeps projects in this order so they don't jump around with activity.
  addedAt: string
  threadCount: number
  // It has its own icon (a favicon or app icon), served at /api/projects/icon?path=…
  icon?: boolean
  // Chosen in Project settings (see Project).
  avatar?: ProjectAvatarKind
  image?: string
  // "No project": the folder holding threads without a project (not a saved project).
  chats?: boolean
}
export type ProviderHealth = { installed: boolean; version?: string }
// View settings shared by every browser and window (kept on the server, sent with live
// updates), unlike per-browser ones such as the theme.
// How the sidebar lists threads: under their projects, one list, or one list by date.
export type GroupBy = 'project' | 'none' | 'date'
export type UiSettings = {
  groupBy: GroupBy
  theme?: 'system' | 'light' | 'dark'
  projectIcons?: boolean
  // Working animations (the agent characters).
  animations?: boolean
  // The agent and settings new threads start with.
  agent?: {
    provider?: Provider
    cwd?: string
    settings: Partial<Record<Provider, import('./agent-settings').AgentSettings>>
  }
  collapsed?: Record<string, boolean>
  // The agents' browser may open public websites (read-only there). Off by default.
  browserPublic?: boolean
  // Phones get push notifications only while you're away from the Mac (default), or always.
  phonePush?: 'away' | 'always'
  music?: { enabled: boolean; url: string; volume: number }
  musicPosition?: { source: string; time: number; index?: number }
}
export type Bootstrap = {
  ui?: UiSettings
  threads: ThreadSummary[]
  projects: ProjectSummary[]
  providers: Record<Provider, ProviderHealth>
  // Editors found on this machine that a project can be opened in.
  editors: { vscode: boolean }
  // Set by the API: this page is on a paired phone; and whether phone access is switched on.
  remote?: boolean
  phoneAccess?: boolean
  // A Deepgram key is configured, so the composer can offer dictation.
  dictation?: boolean
  // Dictation streams live (Deepgram); false: the recording is sent whole when you stop
  // (AssemblyAI's Dictation API).
  dictationLive?: boolean
  // AssemblyAI: the iPhone app can send its recording straight there with a short-lived token.
  dictationDirect?: boolean
  defaultCwd: string
}
// A thread project's git state for the composer. detached: branch is a short commit hash.
// url: the branch (or repository) on GitHub, when the remote is there.
export type GitInfo = {
  branch: string | null
  detached?: boolean
  url?: string
  // The branch's pull request on GitHub, when it has one (looked up separately; see service).
  pullRequest?: PullRequest | null
}
export type PullRequest = { number: number; url: string }
// The message that can be edited or retried: the last thing you sent, once its turn has ended
// (finished, stopped, or failed) and the agent can take that turn back (see TurnCheckpoint).
export function editableMessage(thread: Pick<Thread, 'status' | 'provider' | 'messages'>) {
  if (isActive(thread.status)) return undefined
  const last = [...thread.messages].reverse().find((message) => message.role === 'user')
  const turn = last?.turn
  // A helper's report isn't yours to edit, and a turn another agent ran can't be taken back
  // out of this one's memory.
  if (!turn || last.report || last.resumed || (last.provider && last.provider !== thread.provider))
    return undefined
  const undoable =
    thread.provider === 'claude'
      ? turn.fresh || Boolean(turn.claudeResumeAt)
      : Boolean(turn.codexTurn)
  return undoable ? last : undefined
}
export const isActive = (status: Status) => ['starting', 'working', 'waiting'].includes(status)
