import { CallerGrant, type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { type Kernel } from '@notrecode/kernel/kernel-service'
import {
  type NotificationKind,
  NotificationKinds,
  type NotificationSubject,
  notificationOccurrenceKey,
  notificationText,
  type PublishReceipt,
} from '@notrecode/runtime-contracts/notifications'
import { Clock, Effect, Schema } from 'effect'

/** The producer identity a shell command's terminal notification is published under. */
const toolsCoreProducer: Participant = { id: 'tools-core', kind: 'service' }

/**
 * A command the user ran asked for attention with a terminal escape (OSC 9/99/777). The payload names the command and
 * which escape of that run it was, so draining a stream twice cannot become two rows; never the output around it. It is
 * its own kind rather than the processes plugin's `process.osc`, because the subject is a shell command, not a supervised
 * process, and a kind is declared by exactly one producer.
 */
export const shellOscKind = NotificationKinds.define({
  id: 'shell.osc',
  title: 'A shell command asks for attention',
  look: { icon: 'terminal', label: 'Command' },
  version: 1,
  producer: 'tools-core',
  severity: 'info',
  payload: Schema.Struct({
    command: Schema.String.check(Schema.isMaxLength(200)),
    index: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
})

/** The kind the center accepts from this producer, registered by whoever composes it with the center. */
export const shellNotificationKinds: ReadonlyArray<{
  readonly kind: NotificationKind<unknown>
  readonly owner: { readonly id: string; readonly kind: Participant['kind']; readonly installation: string | null }
}> = [{ kind: shellOscKind, owner: { ...toolsCoreProducer, installation: null } }]

/** One escape of one execution is one notice: the nth escape of the same execution resolves to the same key. */
export const shellOscDedupeKey = (input: { readonly execution: string; readonly index: number }): string =>
  notificationOccurrenceKey({ kind: shellOscKind.id, execution: input.execution, index: input.index })

/** What one terminal notification says, and who reads it. */
export interface ShellOsc {
  /**
   * Which spawn of the command raised it: the shell allocates one per process it starts, so two launches of the same
   * command line are two occurrences and a re-read of one is still one.
   */
  readonly execution: string
  /** The command line, shortened to what a row can show; the same text the legacy `shell <command>` source carried. */
  readonly command: string
  readonly thread: string | null
  /** The human behind the call that ran the command. */
  readonly recipient: string
  /** Which escape of this execution it is. */
  readonly index: number
  readonly title: string
  readonly body: string
}

/**
 * One neutral event, published as the tools-core producer: a center stores it if one is loaded, and nothing happens when
 * it is not. A command that sends no title keeps its row readable with `shell <command>`, as the legacy bridge did.
 */
export const publishShellOsc = Effect.fn('shell osc publish')(function* (input: ShellOsc): Effect.fn.Return<PublishReceipt, never, Kernel> {
  const command = input.command.slice(0, 200)
  const { title, body } = notificationText({ fallback: `shell ${command}`, title: input.title, body: input.body })
  const dedupeKey = shellOscDedupeKey({ execution: input.execution, index: input.index })
  const subject: NotificationSubject = { kind: 'shell', id: command }
  const scoped = input.thread === null ? subject : { ...subject, thread: input.thread }
  return yield* NotificationKinds.publish({
    kind: shellOscKind,
    payload: { command, index: input.index },
    audience: { _tag: 'Participant', participant: input.recipient },
    eventId: dedupeKey.slice(0, 200),
    dedupeKey,
    subject: scoped,
    title,
    body,
    occurredAt: yield* Clock.currentTimeMillis,
  }).pipe(
    withInvocation({
      participant: toolsCoreProducer,
      scope: input.thread === null ? {} : { thread: input.thread },
      correlationId: `shell-notification:${command}`,
    }),
    Effect.provideService(CallerGrant, undefined),
  )
})
