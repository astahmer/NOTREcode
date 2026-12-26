import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { agentOfKind, accountTurn, type CliSeat, throwawayFolder } from '@notrecode/agent-loop/account-turn'
import { modelsInvoke } from '@notrecode/models/contracts'
import { Data, Effect, type FileSystem, type Path, Stream } from 'effect'

/** What one judge call answered: its text, what it spent, and whether it stopped at the output cap. */
interface JudgeAnswer {
  readonly text: string
  readonly costMicros: number
  readonly cutShort: boolean
}

class JudgeCallFailed extends Data.TaggedError('JudgeCallFailed')<{ readonly message: string }> {}

/** One judge turn: a system prompt and one user message in, the answer's text out. */
export type JudgeCall = (request: {
  readonly system: string
  readonly content: string
  /** The answer's cap on an API model; omitted, room for one verdict. */
  readonly maxOutputTokens?: number
}) => Effect.Effect<JudgeAnswer, JudgeCallFailed>

/** A judge on an API model: one `models.invoke` call without tools, priced by the provider, paid by `account` when one is listed. */
export const modelCall =
  (kernel: KernelShape, model: string, account?: string): JudgeCall =>
  request =>
    kernel
      .stream(modelsInvoke, {
        model,
        ...(account === undefined ? {} : { account }),
        system: request.system,
        messages: [{ role: 'user', content: request.content }],
        maxOutputTokens: request.maxOutputTokens ?? 2_000,
        reasoningEffort: 'low',
      })
      .pipe(
        Stream.runCollect,
        Effect.mapError(error => new JudgeCallFailed({ message: error.message })),
        Effect.map(parts => {
          const finish = parts.find(part => part._tag === 'Finish')
          return {
            text: parts.flatMap(part => (part._tag === 'TextDelta' ? [part.delta] : [])).join(''),
            costMicros: finish?.costMicros ?? 0,
            cutShort: finish?.reason === 'length',
          }
        }),
      )

/** A judge answer is one line of JSON; a CLI that has not answered in this long is stuck. */
const callTimeoutSeconds = 300

/**
 * A judge on a subscription: each call is one agent turn on the listed account, with no tools and an empty folder of its
 * own. The subscription bills no tokens, so a call spends 0 µ$ of the judge budget.
 */
export const accountCall =
  (input: {
    readonly kernel: KernelShape
    readonly fs: FileSystem.FileSystem
    readonly path: Path.Path
    readonly scratchRoot: string | undefined
    readonly seat: CliSeat
    readonly model: string
  }): JudgeCall =>
  request =>
    Effect.scoped(
      Effect.gen(function* () {
        const folder = yield* throwawayFolder({
          fs: input.fs,
          path: input.path,
          scratchRoot: input.scratchRoot,
          prefix: 'eval-judge-',
          hint: 'point `evals.scratchRoot` at a folder outside it, or unset it (`notre config unset evals.scratchRoot`)',
        })
        const agent = agentOfKind[input.seat.kind]
        const turn = yield* accountTurn({
          kernel: input.kernel,
          agent,
          account: input.seat.id,
          model: `${agent}/${input.model}`,
          effort: input.seat.kind === 'codex' ? 'low' : null,
          isolation: 'no-tools',
          folder,
          title: 'Eval judge',
          prompt: `${request.system}\n\n${request.content}`,
          timeoutSeconds: callTimeoutSeconds,
        })
        if (turn.stopped !== null) return yield* new JudgeCallFailed({ message: `the judge on ${input.seat.id} did not answer in 5 minutes` })
        if (turn.state !== 'completed')
          return yield* new JudgeCallFailed({
            message: `the judge's turn on ${input.seat.id} ended ${turn.state}${turn.reason === null ? '' : `: ${turn.reason}`}`,
          })

        return { text: turn.reply, costMicros: 0, cutShort: false }
      }),
    ).pipe(
      Effect.catchTags({
        AccountTurnFailed: error => Effect.fail(new JudgeCallFailed({ message: error.message })),
        PlatformError: error => Effect.fail(new JudgeCallFailed({ message: `the judge had no folder to run in: ${error.message}` })),
      }),
      Effect.withSpan('eval judge account call', { attributes: { kind: input.seat.kind, model: input.model } }),
    )
