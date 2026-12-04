import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { markPlannedRestart, shouldResume, takePlannedRestart } from './restart-resume'
import type { Thread } from '../types'

let directory: string
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 't3-mini-restart-'))
})
afterEach(async () => {
  await rm(directory, { recursive: true, force: true })
})

it('takes a fresh marker once, and ignores a missing or stale one', async () => {
  expect(await takePlannedRestart(directory)).toBe(false)
  await markPlannedRestart(directory, 1_000)
  expect(await takePlannedRestart(directory, 1_000 + 30_000)).toBe(true)
  expect(await readdir(directory)).toEqual([])
  expect(await takePlannedRestart(directory, 1_000 + 30_000)).toBe(false)
  // A restart that never came back up, long ago.
  await markPlannedRestart(directory, 1_000)
  expect(await takePlannedRestart(directory, 1_000 + 10 * 60_000)).toBe(false)
  expect(await readdir(directory)).toEqual([])
})

it('continues working turns, not approvals, sub-agents, or a second time', () => {
  const thread = {} as Thread
  expect(shouldResume(thread, 'working')).toBe(true)
  expect(shouldResume(thread, 'starting')).toBe(true)
  expect(shouldResume(thread, 'waiting')).toBe(false)
  expect(shouldResume({ delegateOf: 'lead' } as Thread, 'working')).toBe(false)
  expect(shouldResume({ resumedAfterRestart: true } as Thread, 'working')).toBe(false)
})
