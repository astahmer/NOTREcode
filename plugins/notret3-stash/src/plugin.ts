import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, type Participant } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { migrate } from '@notrecode/storage'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { Clock, Effect, Schema, Semaphore } from 'effect'
import { SqlClient } from 'effect/sql'
import { ComposerStashInvalid, composerStashPush, composerStashTake, operations, type StashAttachment } from './contracts.ts'
import { stashDefaults, StashOptions, type StashOptions as StashOptionsType } from './settings.ts'
import { makeStashStore, migrations, type StashOwner } from './store.ts'
import { stashBinder, stashCommand } from './ui-metadata.ts'

/**
 * The prompt stash (`composerStash.*`): a person's saved composer drafts in SQLite, the newest first. Off unless the
 * NOTREt3 pack turns it on. Only a person may call its operations; their words are confidential, never quoted in an
 * error, a log or a span, and never offered to an agent.
 */

const ownerOf = (participant: Participant): StashOwner => ({ participant: participant.id, installation: participant.installation ?? '' })

const notForAgents = [
  { channel: 'mcp', reason: 'unsent words are for the person who typed them, not for an agent' },
  { channel: 'tools', reason: 'unsent words are for the person who typed them, not for an agent' },
] as const

const exposures = exposeTools({
  name: 'notret3-stash',
  entries: [
    {
      _tag: 'Tool',
      operation: composerStashPush.id,
      title: 'Stash a composer draft',
      omit: notForAgents,
      cli: { path: ['draft-stash', 'push'] },
      render: { _tag: 'Text', lines: ['stashed draft {entry.id}; {count} stashed'] },
    },
    {
      _tag: 'Tool',
      operation: composerStashTake.id,
      title: 'Restore the newest stashed draft',
      omit: notForAgents,
      cli: { path: ['draft-stash', 'take'] },
      render: { _tag: 'Text', lines: ['[[{entry.text}]]'] },
    },
  ],
})

const boundsOf = (options: StashOptionsType) => ({
  maxEntries: options.maxEntries ?? stashDefaults.maxEntries,
  maxTextCharacters: options.maxTextCharacters ?? stashDefaults.maxTextCharacters,
  maxAttachmentCharacters: options.maxAttachmentCharacters ?? stashDefaults.maxAttachmentCharacters,
  maxAttachments: options.maxAttachments ?? stashDefaults.maxAttachments,
})

const invalid = (message: string, hint: string) => new ComposerStashInvalid({ message, hint })

export const makeStashPlugin = (options: StashOptions = {}) =>
  definePlugin({
    id: 'notret3-stash',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      const settings = yield* Schema.decodeUnknownEffect(StashOptions)(options)
      const bounds = boundsOf(settings)
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'notret3-stash', migrations })
      const store = makeStashStore(sql)
      const writes = yield* Semaphore.make(1)
      const serialized = <A, E, R>(effect: Effect.Effect<A, E, R>) => Semaphore.withPermit(writes)(effect)

      const push = Effect.fn('notret3 stash push')(function* (input: { readonly text: string; readonly attachments: ReadonlyArray<StashAttachment> }) {
        const owner = ownerOf((yield* CurrentInvocation).participant)
        const attachmentChars = input.attachments.reduce((total, file) => total + file.dataUrl.length, 0)
        if (input.text.trim() === '' && input.attachments.length === 0) {
          return yield* invalid(
            'there is no draft to stash',
            'Type a message or attach a file, then stash it again.',
          )
        }
        if (input.text.length > bounds.maxTextCharacters) {
          return yield* invalid(
            `the draft is ${input.text.length} characters; a stashed draft holds at most ${bounds.maxTextCharacters}`,
            `Shorten the draft or raise \`notret3-stash.maxTextCharacters\` in Settings.`,
          )
        }
        if (input.attachments.length > bounds.maxAttachments) {
          return yield* invalid(
            `the draft has ${input.attachments.length} attachments; a stashed draft holds at most ${bounds.maxAttachments}`,
            'Remove an attachment or raise `notret3-stash.maxAttachments` in Settings.',
          )
        }
        if (attachmentChars > bounds.maxAttachmentCharacters) {
          return yield* invalid(
            `the attachments are ${attachmentChars} characters; a stashed draft holds at most ${bounds.maxAttachmentCharacters}`,
            'Remove an attachment or raise `notret3-stash.maxAttachmentCharacters` in Settings.',
          )
        }
        const at = yield* Clock.currentTimeMillis
        const written = yield* store.push({
          owner,
          text: input.text,
          attachments: input.attachments,
          at,
          maxEntries: bounds.maxEntries,
        })

        return written
      })

      const take = Effect.fn('notret3 stash take')(function* () {
        const owner = ownerOf((yield* CurrentInvocation).participant)
        return yield* store.take({ owner })
      })

      return [
        contribute(composerStashPush).impl({ name: 'sqlite', strength: 'default', run: input => serialized(push(input)) }),
        contribute(composerStashTake).impl({ name: 'sqlite', strength: 'default', run: () => serialized(take()) }),
        whenLoaded(exposures),
        contributeUi({ plugin: 'notret3-stash', entries: [stashBinder, stashCommand] }),
      ]
    }),
  })

/** The stash plugin with every bound at its default. */
export const stashPlugin = makeStashPlugin()
