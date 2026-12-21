import { defineScenes } from '@notrecode/ui-scenes/contracts'
import type { DshSession } from '../src/contracts.ts'

/**
 * The thread list's DSH group (`plugins/sessions/src/ui/dsh-sessions.ts`, `sessions.dshLive` on): DSH's threads newest
 * first, one of them working, on a desktop and on a phone; the group with no DSH session on this machine, still reading,
 * and refused (the live view is off).
 */

const at = 1_796_490_000_000

const session = (id: string, over: Partial<DshSession>): DshSession => ({
  thread: `dsh:session-${id}`,
  title: '',
  cwd: '/Users/someone/dev/notrecode',
  createdAt: at - 7_200_000,
  updatedAt: at - 60_000,
  working: false,
  turns: 2,
  steps: 6,
  link: `http://127.0.0.1:3080/?thread=session-${id}`,
  ...over,
})

const listed = {
  sessions: [
    session('1', { title: 'Fix the flaky login redirect test', working: true }),
    session('2', { title: 'Port the Usage page to Effect UI', updatedAt: at - 840_000 }),
    session('3', { title: 'Theme tokens audit', cwd: '/Users/someone/dev/dshfiles', updatedAt: at - 10_800_000 }),
  ],
}

const watch = (output: { readonly sessions: ReadonlyArray<DshSession> }) => ({ operation: 'sessions.dshWatch', reply: { ok: true as const, output } })

export default defineScenes({
  plugin: 'sessions',
  scenes: [
    {
      id: 'sessions-dsh-empty',
      label: 'The DSH group with no DSH session on this machine',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [watch({ sessions: [] })],
    },
    { id: 'sessions-dsh-loading', label: 'DSH’s sessions are still being read: the group head only', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'sessions-dsh-error',
      label: 'DSH’s sessions could not be read: the group says why',
      state: 'error',
      viewport: 'desktop',
      fixtures: [{ operation: 'sessions.dshWatch', reply: { ok: false, error: 'DshLiveDisabled: Turn it on with `notre config set sessions.dshLive true`.' } }],
    },
    {
      id: 'sessions-dsh-populated',
      label: 'DSH’s threads newest first, one of them working',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [watch(listed)],
    },
    { id: 'sessions-dsh-phone', label: 'The DSH group on a phone', state: 'phone', viewport: 'phone', fixtures: [watch(listed)] },
  ],
})
