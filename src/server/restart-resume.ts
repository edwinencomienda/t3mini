// Agents keep going after a planned restart: `t3mini restart`, which reinstalls and updates also
// run to restart onto the new binary. A crash or `t3mini stop` doesn't count; those turns stay
// stopped, as before.
//
// The CLI leaves a marker in the data folder just before it stops the server
// (markPlannedRestart). The new server takes it on startup (takePlannedRestart); if it's there
// and fresh, every turn the restart cut off gets one automatic follow-up in the same agent
// session (AgentService.resumeAfterRestart), so the agent picks up where it was.
//
// Each turn is continued at most once (Thread.resumedAfterRestart), so a restart that keeps
// failing can't loop. A turn that was waiting for your approval isn't continued: what it asked
// to do still needs you.

import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Status, Thread } from '../types'

const markerFile = (dataDir: string) => join(dataDir, 'restart-resume.json')
// Older than this, the marker is from a restart that never came back up: ignored.
const maxAge = 2 * 60_000

export async function markPlannedRestart(dataDir: string, now = Date.now()) {
  await writeFile(markerFile(dataDir), JSON.stringify({ at: now }), { mode: 0o600 })
}

// Whether this start follows a planned restart. Always removes the marker.
export async function takePlannedRestart(dataDir: string, now = Date.now()) {
  const path = markerFile(dataDir)
  const text = await readFile(path, 'utf8').catch(() => '')
  if (!text) return false
  await rm(path, { force: true })
  try {
    const at = (JSON.parse(text) as { at?: unknown }).at
    return typeof at === 'number' && now - at >= 0 && now - at < maxAge
  } catch {
    return false
  }
}

// Whether a turn the restart cut off (it was `status` then) should be continued.
export function shouldResume(thread: Thread, status: Status) {
  if (status === 'waiting') return false
  // Sub-agents belong to their lead's turn; the lead continues and decides what to run again.
  if (thread.delegateOf) return false
  return !thread.resumedAfterRestart
}

// What the agent reads (and the thread shows as a note) when its turn continues.
export const resumeNote =
  't3 mini restarted in the middle of your last turn, so it was cut off. Your last step may not ' +
  'have finished: check the current state (files, running commands, git) before relying on it, ' +
  'then continue the task from where you were. If it was already done, say so briefly.'

export const interruptedByRestart = 'The server restarted during this turn.'
export const waitingCutByRestart =
  't3 mini restarted while this was waiting for your approval. Send a message to continue.'
