import { type Contribution, Verdict } from '@notrecode/kernel/contribution'
import { type AnyOperation } from '@notrecode/kernel/operation'
import { contributionPoint } from '@notrecode/runtime-contracts/contributions'
import { Effect, Schema } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import type { BlockPhase } from './format.ts'

/** What a block builds for one operation: a contribution spec without its meta (the composition adds name, band, match). */
export type BlockSpec =
  | Pick<Extract<Contribution['spec'], { readonly phase: 'admit' }>, 'phase' | 'guard'>
  | Pick<Extract<Contribution['spec'], { readonly phase: 'prepare' }>, 'phase' | 'map'>
  | Pick<Extract<Contribution['spec'], { readonly phase: 'finalize' }>, 'phase' | 'map'>
  | Pick<Extract<Contribution['spec'], { readonly phase: 'observe' }>, 'phase' | 'tap'>

export interface BlockContext {
  /** The `use` entry's name, unique within the composition. */
  readonly name: string
  readonly phase: BlockPhase
  /** Where the composition came from (`store v3`, a file path): for messages and logs. */
  readonly source: string
}

/**
 * A building block a plugin offers to compositions: a parameterized contribution. `make` runs in the compositions
 * plugin's setup with the decoded parameters and returns, per operation, the phase hook. `R` names the services it needs
 * (a process spawner for a command hook); the composition root provides them.
 */
export interface CompositionBlock<R = never> {
  readonly id: string
  readonly description: string
  readonly phases: ReadonlyArray<BlockPhase>
  /** JSON Schema of `with`, as `compositions.blocks` shows it. */
  readonly paramsSchema: Schema.Json
  readonly make: (
    input: BlockContext & { readonly params: Schema.Json | undefined },
  ) => Effect.Effect<(operation: AnyOperation) => BlockSpec, BlockParamsInvalid, R>
}

class BlockParamsInvalid extends Schema.TaggedError<BlockParamsInvalid>()('BlockParamsInvalid', {
  block: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

/** Types a block against its parameter Schema; the parameters are decoded once, when the composition is applied. */
export const defineBlock = <P, R = never>(options: {
  readonly id: string
  readonly description: string
  readonly phases: ReadonlyArray<BlockPhase>
  readonly params: Schema.Codec<P, unknown>
  readonly make: (input: BlockContext & { readonly params: P }) => Effect.Effect<(operation: AnyOperation) => BlockSpec, never, R>
}): CompositionBlock<R> => ({
  id: options.id,
  description: options.description,
  phases: options.phases,
  paramsSchema: Schema.decodeUnknownSync(Schema.Json)(Schema.toJsonSchemaDocument(options.params).schema),
  make: input =>
    Effect.flatMap(
      Schema.decodeUnknownEffect(options.params)(input.params ?? {}).pipe(
        Effect.mapError(
          error =>
            new BlockParamsInvalid({
              block: options.id,
              message: `${input.source}: block ${options.id} (${input.name}) has invalid "with": ${error.message}`,
              hint: `notre compositions blocks lists ${options.id}'s parameters.`,
            }),
        ),
      ),
      params => options.make({ ...input, params }),
    ),
})

const Reason = Schema.Struct({ reason: Schema.NonEmptyString })

/** `compositions/deny`: refuse the operation (a policy written as data). */
const denyBlock = defineBlock({
  id: 'compositions/deny',
  description: 'Refuses the operation with a reason (admit).',
  phases: ['admit'],
  params: Reason,
  make: input => Effect.succeed(() => ({ phase: 'admit', guard: () => Effect.succeed(Verdict.deny(input.params.reason)) })),
})

/** `compositions/ask`: ask a person before the operation runs. */
const askBlock = defineBlock({
  id: 'compositions/ask',
  description: 'Asks a person to approve each call (admit); the approval path is the caller’s (agent turn, runs.approve, MCP elicitation).',
  phases: ['admit'],
  params: Reason,
  make: input => Effect.succeed(() => ({ phase: 'admit', guard: () => Effect.succeed(Verdict.ask(input.params.reason)) })),
})

export const coreBlocks: ReadonlyArray<CompositionBlock> = [denyBlock, askBlock]

/** A block another package offers compositions (its entry's `offers`), made for the directory its commands run in. */
export type OfferedBlock = (input: { readonly cwd: string }) => CompositionBlock<ChildProcessSpawner.ChildProcessSpawner>

export const offeredBlocks = contributionPoint<OfferedBlock>('compositions.blocks')
