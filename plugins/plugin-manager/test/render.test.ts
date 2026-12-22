import { assert, describe, it } from '@effect/vitest'
import { renderOutput } from '@notrecode/runtime-contracts/render'
import type { UpdateStatus } from '../src/contracts.ts'
import { installationUpdatesRender } from '../src/exposures.ts'

/**
 * What `notre installation updates` and `notre installation fetch` print (`plugin-manager`'s Update NOTREcode panel reads
 * the same answer): the checkout, then a line per revision waiting with the date it landed, then how to take them.
 */

const revision = (short: string, subject: string, author: string, at: number) => ({
  commit: `${short}${'0'.repeat(32)}`,
  short,
  subject,
  author,
  at,
})

const now = 1_764_800_000_000

const waiting: UpdateStatus = {
  checkout: {
    directory: '/srv/notrecode',
    vcs: 'git',
    remote: 'origin',
    branch: 'main',
    head: 'a1b2c3d4',
    headAt: now - 5 * 60 * 60_000,
    repositoryUrl: 'https://github.com/astahmer/notrecode',
  },
  behind: 2,
  ahead: 0,
  restart: 0,
  notRunning: [],
  restartPlan: null,
  incoming: [
    revision('yxvllqnt', 'fix(ui): align the backdrop fade', 'neolectron', now - 3 * 60 * 60_000),
    revision('tnwrytty', 'feat(ui): add the Koi Pond theme', 'Josselin', now - 2 * 24 * 60 * 60_000),
  ],
  files: 14,
  installs: true,
  fetchedAt: now - 3 * 60 * 60_000,
  canApply: true,
  blocked: null,
  changed: [],
  commands: ['cd /srv/notrecode', 'git fetch origin main', 'git merge --ff-only origin/main', 'pnpm install', 'notre serve'],
  unavailable: null,
}

describe('installation updates, as every channel prints it', () => {
  it('lists each waiting revision with the date it landed, in the same words as the web panel', () => {
    const lines = (renderOutput({ spec: installationUpdatesRender, output: waiting, now })?.lines ?? []).map(line => line.text)
    assert.includeMembers(lines, [
      '  yxvllqnt fix(ui): align the backdrop fade — neolectron · 3h ago',
      '  tnwrytty feat(ui): add the Koi Pond theme — Josselin · 2d ago',
    ])
    assert.strictEqual(lines[0], '/srv/notrecode (git) at a1b2c3d4, following origin/main')
    assert.strictEqual(lines[1], '2 new revision(s) · 14 files changed · fetched 2025-12-03T19:13:20.000Z')
  })

  it('names the revisions the checkout holds that the server does not run yet, and the restart that runs them', () => {
    const text = (output: UpdateStatus) => (renderOutput({ spec: installationUpdatesRender, output, now })?.lines ?? []).map(line => line.text)
    assert.include(
      text({ ...waiting, behind: 0, incoming: [], restart: 3 }),
      '3 revision(s) in the checkout this server does not run yet: `notre serve --restart` runs them.',
    )
    assert.notInclude(text(waiting).join('\n'), 'does not run yet')
  })
})
