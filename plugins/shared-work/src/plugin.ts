import { secretsSet } from '@notrecode/runtime-contracts/secret-backends'
import { Secrets } from '@notrecode/runtime-contracts/secrets'
import { contribute } from '@notrecode/kernel/contribution'
import { isLoaded, Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { callerDecides } from '@notrecode/runtime-contracts/person-only'
import { RuntimeLocations } from '@notrecode/runtime-contracts/profile'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { workstreamBoard } from '@notrecode/workstream/contracts'
import { Effect, FileSystem, Option, Path, Schema } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { sharedClient } from './client.ts'
import {
  operations,
  sharedConnect,
  sharedDisconnect,
  sharedHandIn,
  sharedInvite,
  sharedJoin,
  sharedList,
  sharedOpenTasks,
  sharedPreview,
  sharedShare,
  sharedTake,
  SharedWorkFailure,
} from './contracts.ts'
import { previewItems } from './preview.ts'
import { sharedItem, sharedPage } from './ui-metadata.ts'
import { sharedWorkSource } from './work-source.ts'

const exposures = exposeTools({
  name: 'shared-work',
  entries: [
    ...[sharedTake, sharedHandIn].map(operation => ({
      _tag: 'Tool' as const,
      operation: operation.id,
      render: {
        _tag: 'Text' as const,
        lines: [
          { when: '{_tag|map:Granted=yes,*=}', lines: ['{claim.state} by {claim.holder} until {claim.endsAt|time} · claim {claim.number} · epoch {epoch}'] },
          { when: '{_tag|map:Held=yes,*=}', lines: ['Held by {claim.holder} until {claim.endsAt|time}. Choose another task.'] },
          { when: '{_tag|map:Refused=yes,*=}', lines: ['Refused ({reason}). Refresh shared work and check the claim.'] },
        ],
      },
    })),
    {
      _tag: 'Internal',
      operation: sharedInvite.id,
      reason: 'Its link is shown once in the Shared page’s protected field; a flag or a tool would keep it in history.',
    },
    {
      _tag: 'Internal',
      operation: sharedJoin.id,
      reason: 'A person pastes the invite link in the protected field on the Shared page; a flag or a tool would keep it in history.',
    },
    { _tag: 'Tool', operation: sharedConnect.id, render: { _tag: 'Text', lines: ['Connected to {workspace} · {count} tasks'] } },
    { _tag: 'Tool', operation: sharedDisconnect.id, render: { _tag: 'Text', lines: ['Disconnected from shared work.'] } },
    {
      _tag: 'Tool',
      operation: sharedList.id,
      render: {
        _tag: 'Text',
        lines: [
          '{workspace}',
          {
            each: 'items',
            lines: [
              '{id}  {title}',
              { when: '{canTake}', lines: ['Available'] },
              { when: '{done}', lines: ['Done'] },
              { when: '{claim.holder}', lines: ['{claim.holder} until {claim.endsAt|time}'] },
              { when: '{pullRequest}', lines: ['PR #{pullRequest}'] },
              '{text}',
            ],
            empty: 'No shared tasks.',
          },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: sharedOpenTasks.id,
      render: { _tag: 'Text', lines: [{ each: 'items', lines: ['{id}  {title}'], empty: 'No open task to share.' }] },
    },
    {
      _tag: 'Tool',
      operation: sharedPreview.id,
      render: {
        _tag: 'Text',
        lines: [
          '{address} / {workspace} · version {version}',
          { each: 'publicItems', lines: ['{id}  {title}', '{text}'], empty: 'Choose open tasks to preview.' },
        ],
      },
    },
    { _tag: 'Tool', operation: sharedShare.id, render: { _tag: 'Text', lines: ['Shared the reviewed tasks · version {version}'] } },
  ],
})

const RuntimeInfo = Schema.Struct({ project: Schema.NullOr(Schema.String) })
const decodeRuntimeInfo = Schema.decodeUnknownOption(RuntimeInfo)

/** The project notrecode runs in (`runtime.info`): the repository a preview reads the board of; null when there is none. */
const runProject = Effect.gen(function* () {
  const kernel = yield* Kernel
  if (Option.isNone(yield* Effect.option(kernel.operation('runtime.info')))) return null
  const info = Option.flatMap(yield* Effect.option(kernel.invokeEncoded('runtime.info', {})), decodeRuntimeInfo)

  return Option.isSome(info) ? info.value.project : null
})

/**
 * The Workstream board of the project notrecode runs in: what a review and the chooser both read. Without Workstreams
 * there is no board to read, so both stop and name the switch that turns it on.
 */
const boardRows = Effect.fn('shared board')(function* () {
  const kernel = yield* Kernel
  if (!(yield* isLoaded(kernel, workstreamBoard.id)))
    return yield* new SharedWorkFailure({
      message: 'Workstreams is off, so there are no tasks to review for sharing.',
      hint: 'Enable Workstreams with `notre plugins enable workstream`, then review the tasks again.',
    })
  const root = yield* runProject
  if (root === null)
    return yield* new SharedWorkFailure({
      message: 'no repository to read: notrecode runs outside a project',
      hint: 'Run `notre` from inside the repository that holds the tasks.',
    })

  return yield* kernel.invoke(workstreamBoard, { roots: [root], changelog: false }).pipe(
    Effect.mapError(() => new SharedWorkFailure({ message: 'Could not read the tasks of this project.', hint: 'Check the work files, then review again.' })),
    Effect.map(board => board.rows),
  )
})

/** The public text of the reviewed tasks; nothing picked reads no repository at all. */
const selection = Effect.fn('shared review')(function* (ids: ReadonlyArray<string>) {
  if (ids.length === 0) return []

  return yield* previewItems(yield* boardRows(), ids)
})

/** The open tasks a maintainer may choose from: every open item of the board, without its body. */
const openTasks = Effect.fn('shared open tasks')(function* () {
  return {
    items: (yield* boardRows()).filter(row => row.kind === 'item' && row.state === 'open').map(row => ({ id: row.id, title: row.title })),
  }
})

export const sharedWorkPlugin = () =>
  definePlugin({
    id: 'shared-work',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      const locations = Option.getOrNull(Option.flatMap(yield* Effect.serviceOption(RuntimeLocations), Option.fromNullishOr))
      const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>()
      const secrets = yield* Effect.serviceOption(Secrets)

      const client = sharedClient(locations?.dataDir ?? '', alias => (Option.isSome(secrets) ? secrets.value.resolve(alias) : Effect.fail('unavailable')))
      const installed = <A, R>(action: Effect.Effect<A, SharedWorkFailure, R>) =>
        locations === null
          ? Effect.fail(new SharedWorkFailure({ message: 'No installation.', hint: 'Open Work from an installation.' }))
          : action.pipe(Effect.provide(services), Effect.provide(FetchHttpClient.layer))

      return [
        contribute(sharedTake).impl({ name: 'service', strength: 'default', run: input => installed(client.take(input)) }),
        contribute(sharedHandIn).impl({ name: 'service', strength: 'default', run: input => installed(client.handIn(input)) }),
        contribute(sharedInvite).impl({
          name: 'service',
          strength: 'default',
          // The invitation link comes back redacted, for the page's masked field alone: invite stays off the CLI, the
          // agent tools and the MCP server, where a shown-then-forgotten value has nowhere to go.
          run: ({ name }) =>
            Effect.gen(function* () {
              if (!(yield* callerDecides))
                return yield* new SharedWorkFailure({
                  message: 'Only a maintainer invites a contributor.',
                  hint: 'Open Workstreams › Shared on your own installation and press Invite there.',
                })

              return yield* installed(client.invite(name))
            }),
        }),
        contribute(sharedJoin).impl({
          name: 'service',
          strength: 'default',
          run: ({ link }) =>
            Effect.gen(function* () {
              if (!(yield* callerDecides))
                return yield* new SharedWorkFailure({ message: 'Only you can join.', hint: 'Paste your invite link in Workstreams › Shared yourself.' })
              const kernel = yield* Kernel
              if (Option.isNone(yield* Effect.option(kernel.operation(secretsSet.id))))
                return yield* new SharedWorkFailure({ message: 'No secret store.', hint: 'Enable Secret stores before joining.' })

              return yield* installed(
                // The token goes to the secret store and is shown nowhere: the field takes the link, never gives one back.
                client.join(link, value => kernel.invoke(secretsSet, { value, for: 'shared-work' }).pipe(Effect.map(saved => saved.reference))),
              )
            }),
        }),
        contribute(sharedShare).impl({
          name: 'service',
          strength: 'default',
          run: review =>
            Effect.gen(function* () {
              const items = yield* selection(review.publicItems.map(item => item.id))
              return yield* installed(client.share(review, items))
            }),
        }),
        contribute(sharedPreview).impl({
          name: 'service',
          strength: 'default',
          run: ({ ids }) =>
            Effect.gen(function* () {
              const items = yield* selection(ids)

              return { ...(yield* installed(client.preview)), publicItems: items }
            }),
        }),
        contribute(sharedOpenTasks).impl({ name: 'board', strength: 'default', run: () => openTasks() }),
        contribute(sharedConnect).impl({ name: 'service', strength: 'default', run: input => installed(client.connect(input)) }),
        contribute(sharedList).impl({ name: 'service', strength: 'default', run: () => installed(client.list) }),
        contribute(sharedDisconnect).impl({ name: 'service', strength: 'default', run: () => installed(client.disconnect) }),
        whenLoaded(exposures),
        // Its own rows in the Workstreams list (`workstream.sources`, source `Shared`), only while Workstreams is on and
        // this installation joined a shared list.
        ...sharedWorkSource(locations === null ? Effect.succeed(false) : client.joined.pipe(Effect.provide(services))).map(whenLoaded),
        contributeUi({ plugin: 'shared-work', entries: [sharedPage, sharedItem] }),
      ]
    }),
  })
