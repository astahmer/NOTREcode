import { Kernel } from '@notrecode/kernel/kernel-service'
import { PluginOperationFailed } from './contracts.ts'
import { Effect, Schema } from 'effect'

/** The request a first task posts: read the project and explain it, change nothing. */
const request =
  'Explain this repository: what it is for, how it is laid out, how to build, run and test it, and where you would start reading. Read only; change nothing.'

const title = 'Explain this project'

const Created = Schema.Struct({ id: Schema.String })
const Started = Schema.Struct({ runId: Schema.String })

/** One call by id, its output decoded: the steps the task chains are other plugins' operations. */
const call = <A>(operation: string, input: Schema.Json, output: Schema.Codec<A, unknown>) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const answered = yield* kernel.invokeEncoded(operation, input)
    return yield* Schema.decodeUnknownEffect(output)(answered)
  }).pipe(
    Effect.mapError(
      error =>
        new PluginOperationFailed({
          message: `Explain this project could not ${operation}: ${error.message}`,
          hint: 'Check the account in AI accounts (or `notre accounts list`), then press Explain this project again, or skip it and start a thread yourself.',
        }),
    ),
  )

/**
 * Opens the thread, switches it to plan mode, posts the request and starts the turn. An agent id runs that agent on its
 * CLI's own model; any other route is a model the native loop runs; no route is what a new thread starts with.
 */
const explainRepo = (input: { readonly route?: string | undefined; readonly project?: string | undefined; readonly wait?: boolean | undefined }) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const thread = yield* call('threads.create', input.project === undefined ? { title } : { title, project: input.project }, Created)
    yield* call('agent.mode', { threadId: thread.id, mode: 'plan' }, Schema.Unknown)
    yield* call('messages.send', { thread: thread.id, parts: [{ _tag: 'Text', text: request }] }, Schema.Unknown)
    const route = input.route === '' ? undefined : input.route
    const isAgent = route !== undefined && (yield* Effect.isSuccess(kernel.invokeEncoded('agents.get', { id: route })))
    const target = route === undefined ? {} : isAgent ? { agent: route } : { model: route }
    const run = yield* call('agent.run', { threadId: thread.id, wait: input.wait === true, ...target }, Started)

    return { id: thread.id, title, runId: run.runId }
  }).pipe(Effect.withSpan('onboarding explain-repo'))

export const FirstTask = { explainRepo, title } as const
