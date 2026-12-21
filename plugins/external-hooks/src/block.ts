import { defineBlock, offeredBlocks } from '@notrecode/compositions/blocks'
import { Effect, Schema } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { HookEventSchema } from './format.ts'
import { type ActiveHook, HookContributions } from './hooks.ts'
import { runHook } from './runner.ts'

const CommandParams = Schema.Struct({
  command: Schema.NonEmptyString,
  /** The Claude Code event whose stdin JSON and exit-code contract the command expects. Default by phase: admit/prepare → PreToolUse, finalize/observe → PostToolUse. */
  event: Schema.optionalKey(HookEventSchema),
  timeoutSeconds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 600 }))),
  /** `block`: a crash or timeout refuses the call; default `continue` lets it through. */
  onFailure: Schema.optionalKey(Schema.Literals(['continue', 'block'])),
})

/**
 * `external-hooks/command`: a Claude Code style command hook as a composition building block, for a composition that
 * wires a hook to one operation (`use: [{ block: external-hooks/command, operation: shell.run, phase: admit, with: { command } }]`).
 * The composition is the approval: it is a person's `operations.configure`, an approved proposal or a trusted file.
 */
export const commandHookBlock = (options: { readonly cwd: string }) =>
  defineBlock({
    id: 'external-hooks/command',
    description: 'Runs a Claude Code style hook command (stdin JSON, exit 2 blocks, JSON decisions) at this phase of the operation.',
    phases: ['admit', 'prepare', 'finalize', 'observe'],
    params: CommandParams,
    make: input =>
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

        const event = input.params.event ?? (input.phase === 'admit' || input.phase === 'prepare' ? 'PreToolUse' : 'PostToolUse')
        const hook = {
          id: input.name,
          event,
          matcher: '',
          command: input.params.command,
          timeoutMs: (input.params.timeoutSeconds ?? 60) * 1000,
          async: input.phase === 'observe',
          onFailure: input.params.onFailure ?? 'continue',
          source: input.source,
        }
        const runtime = {
          cwd: options.cwd,
          participants: 'all' as const,
          rewrites: HookContributions.rewriteCache(),
          run: (_: ActiveHook, payload: Schema.Json) =>
            runHook({ spawner, command: hook.command, cwd: options.cwd, payload, timeoutMs: hook.timeoutMs }).pipe(
              Effect.withSpan('external hook run', { attributes: { hook: hook.id, event: hook.event } }),
            ),
          record: () => Effect.void,
        }
        const built = HookContributions.of(hook, runtime)
        return operation => {
          const spec = built.map(each => each.build(operation)).find(each => each.phase === input.phase)
          if (spec === undefined || spec.phase === 'impl' || spec.phase === 'around')
            return { phase: 'observe', tap: () => Effect.logWarning(`block ${input.name}: event ${event} has no ${input.phase} step`) }
          return spec
        }
      }),
  })

/** What this package offers compositions (`external-hooks` entry `offers`): the block, for compositions' working directory. */
export const commandHookOffer = offeredBlocks.offer(commandHookBlock)
