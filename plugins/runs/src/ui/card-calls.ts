import { askPerson } from '@notrecode/web-plugin/ask-person'
import { Intent, type KernelClient } from '@notrecode/web-plugin/client'
import { copyText } from '@notrecode/web-plugin/clipboard'
import type { PageDialog } from '@notrecode/web-plugin/dialog'
import { Effect, Option, Schema } from 'effect'
import { runsApprove, runsReject, runsRetry } from '../follow-contracts.ts'
import { type ApprovalAnswer, type NotesAsked, RunControlMessage, runFailed } from './run-control-part.ts'

/** The fields of a `participants.resolve` answer the receipt needs: the id and its display name. */
const ResolvedNames = Schema.Struct({ profiles: Schema.Array(Schema.Struct({ participant: Schema.String, name: Schema.String })) })

const decodeNotes = Schema.decodeUnknownOption(Schema.Struct({ notes: Schema.Array(Schema.String) }))

/** What `runs.approve` is sent: bound to the request the card showed (M6), and remembered for the thread when asked (D49). */
const approveInput = (answer: { readonly runId: string; readonly approval: string; readonly request: string | null; readonly remember: boolean }) => {
  // The same approval answered twice (two presses, a retry) is one intent: the server records it once.
  const idempotencyKey = Intent.of('approve', answer.runId, answer.approval)
  const bound =
    answer.request === null
      ? { runId: answer.runId, approval: answer.approval, idempotencyKey }
      : { runId: answer.runId, approval: answer.approval, request: answer.request, idempotencyKey }
  return answer.remember ? { ...bound, remember: 'thread' as const } : bound
}

/**
 * What the run control part needs only once its card is drawn: the answers to it, a held run's buttons and the name on a
 * receipt. Part of the card's chunk (`run-control-component.ts`), so the page's first load carries none of it
 * (`apps/web/test/bundle-budget.test.ts`).
 */
export class CardCalls {
  /**
   * Trusts a held run's project once a person said yes in the page dialog, through the operation setup's own button calls.
   * The server then checks the runs held for that project again: one it can start starts by itself, and the card of any
   * other says what to do next.
   */
  static readonly trustHeldProject = (
    client: Pick<KernelClient['Service'], 'invokeById'>,
    dialogs: PageDialog['Service'],
    project: string,
  ): Effect.Effect<RunControlMessage> =>
    askPerson<RunControlMessage | 'yes'>(dialogs, {
      plugin: 'runs',
      title: 'Trust this project?',
      body: `${project}\n\nNOTREcode loads this folder's settings, plugins and hooks, which can run commands on this machine. Then the waiting turn is checked again.`,
      confirmLabel: 'Trust',
      tone: 'primary',
      yes: 'yes',
      no: RunControlMessage.Delivered(),
      busy: message => RunControlMessage.Failed({ message, tag: '' }),
    }).pipe(
      Effect.flatMap(answer =>
        answer === 'yes'
          ? client.invokeById('trust.grant', { project, confirm: true }).pipe(
              Effect.as(RunControlMessage.Delivered()),
              Effect.catch(error => Effect.succeed(runFailed(error))),
            )
          : Effect.succeed(answer),
      ),
    )

  /** The held run's command onto the clipboard; a page that may not write there says to copy it by hand. */
  static readonly copyHeldCommand = (command: string): Effect.Effect<RunControlMessage> =>
    copyText(command).pipe(
      Effect.map(copied =>
        copied
          ? RunControlMessage.CopiedHeld()
          : RunControlMessage.Failed({ message: 'Could not copy the command: select it above and copy it by hand.', tag: '' }),
      ),
    )

  /**
   * A participant's display name: `participants.resolve`, falling back to the id when the plugin is off or refuses.
   */
  static readonly participantName = (client: Pick<KernelClient['Service'], 'invokeById'>, participant: string): Effect.Effect<string> =>
    client.invokeById('participants.resolve', { ids: [participant] }, { readOnly: true }).pipe(
      Effect.map(answer =>
        Option.match(Schema.decodeUnknownOption(ResolvedNames)(answer), {
          onNone: () => participant,
          onSome: ({ profiles }) => profiles.find(profile => profile.participant === participant)?.name ?? participant,
        }),
      ),
      Effect.match({ onFailure: () => participant, onSuccess: name => name }),
    )

  static readonly answerApproval = (
    client: KernelClient['Service'],
    { runId, approval, approve, request, remember, reason }: ApprovalAnswer,
  ): Effect.Effect<RunControlMessage> =>
    (approve
      ? client.invoke(runsApprove, approveInput({ runId, approval, request, remember }))
      : client.invoke(runsReject, {
          runId,
          approval,
          reason: reason === '' ? 'rejected in the web UI' : reason,
          idempotencyKey: Intent.of('reject', runId, approval),
        })
    ).pipe(
      Effect.flatMap(result => {
        const decision = result.decision
        return result.recorded || decision === null
          ? Effect.succeed(RunControlMessage.Answered({ approval, state: result.run.state, decided: null }))
          : CardCalls.participantName(client, decision.by).pipe(
              Effect.map(name => RunControlMessage.Answered({ approval, state: result.run.state, decided: { kind: decision.kind, name, race: true } })),
            )
      }),
      // The call changed after the card drew it: the words the phone card uses (multiplayer §8.8), not the server's.
      Effect.catchTag('ApprovalChanged', () => Effect.succeed(RunControlMessage.Failed({ message: 'Changed, review again', tag: 'ApprovalChanged' }))),
      Effect.catch(error => Effect.succeed(runFailed(error))),
    )

  static readonly retry = (client: KernelClient['Service'], runId: string): Effect.Effect<RunControlMessage> =>
    client.invoke(runsRetry, { runId }).pipe(
      Effect.map(run => RunControlMessage.Retried({ runId, state: run.state })),
      Effect.catch(error => Effect.succeed(runFailed(error))),
    )

  static readonly notesNow = (
    client: Pick<KernelClient['Service'], 'invokeById'>,
    { approval, operationId, input, asked }: NotesAsked,
  ): Effect.Effect<RunControlMessage> =>
    client.invokeById(operationId, input, { readOnly: true }).pipe(
      Effect.map(answer => Option.match(decodeNotes(answer), { onNone: () => asked, onSome: ({ notes }) => notes })),
      Effect.catch(() => Effect.succeed(asked)),
      Effect.map(notes => RunControlMessage.ReadChangeNotes({ approval, notes })),
    )
}
