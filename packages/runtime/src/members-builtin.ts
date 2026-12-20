import { RuntimeConfig } from '@notrecode/runtime-contracts/services'
import { definePlugin } from '@notrecode/kernel/plugin'
import { MembersOptions } from '@notrecode/members/config'
import { Effect } from 'effect'
import { builtin, type BuiltinPlugin } from './builtins.ts'
import { loadPlugin } from './plugin-loader.ts'

/**
 * Organizations, members, roles, invitations and per-thread sharing (`orgs.*`, `members.*`, `threads.share`,
 * `threads.unshare`, `threads.access`). On by default (invite-collab lead decision, 2026-11-26): setup does no I/O and
 * starts no fiber, and an installation stays open until the first `orgs.create`, so a single user pays nothing. The
 * configured participant (and the kernel's `local` default) own the installation; server token participants are offered
 * as member candidates.
 */
export const membersBuiltin = (): BuiltinPlugin =>
  builtin({
    id: 'members',
    description: 'Multiplayer permissions: organizations, projects, members (people, tokens, devices, peers), roles, invitations, private and shared threads.',
    enabledByDefault: true,
    // Only a second person makes an organization: a solo installation leaves it off until the first Share (M34).
    people: true,
    config: MembersOptions,
    manifest: {
      tags: ['collaboration', 'security'],
      area: 'general',
      name: 'Members',
      requires: { plugins: ['threads'] },
      // Its guards read a page's scope from `spaces.scopeOf` when spaces is on.
      after: ['spaces'],
      capabilities: { operations: ['orgs.*', 'members.*', 'threads.access', 'threads.share', 'threads.unshare'] },
    },
    load: async config => {
      const { makeMembersPlugin } = await loadPlugin('@notrecode/members')
      return [
        definePlugin({
          id: 'members',
          version: '0.1.0',
          operations: (await import('@notrecode/members/contracts')).operations,
          setup: Effect.gen(function* () {
            const runtime = yield* RuntimeConfig
            return yield* makeMembersPlugin({
              ...config,
              owners: [...new Set(['local', runtime.participant.id, ...(config.owners ?? [])])],
              knownParticipants: [
                { participant: runtime.participant.id, source: 'local', name: null },
                ...runtime.server.tokens.map(token => ({ participant: token.participant.id, source: 'token' as const, name: null })),
              ],
            }).setup
          }),
        }),
      ]
    },
  })
