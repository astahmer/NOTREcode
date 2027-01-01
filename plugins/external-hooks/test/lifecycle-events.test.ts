import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent as agentCaller } from '@notrecode/kernel-test/invocation'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Duration, Effect, FileSystem, Layer, Option, Path, Schedule, Schema } from 'effect'
import { externalHooksPlugin, hooksList } from '../src/index.ts'

/**
 * The seams a Claude Code `SessionEnd`, `PostCompact` and `WebFetch` hook observes: ending a thread, compacting a
 * thread's prompt, fetching a URL. Stand-ins with the operations' real ids and input fields, so the hook reads what it
 * reads in Claude Code.
 */
const threadsArchive = defineOperation({
  id: 'threads.archive',
  kind: 'mutation',
  input: Schema.Struct({ thread: Schema.String }),
  output: Schema.Struct({ id: Schema.String, archivedAt: Schema.Number }),
})
const contextCompact = defineOperation({
  id: 'context.compact',
  kind: 'mutation',
  input: Schema.Struct({ threadId: Schema.String, force: Schema.optionalKey(Schema.Boolean) }),
  output: Schema.Struct({ compacted: Schema.Boolean }),
})
const webFetch = defineOperation({
  id: 'web.fetch',
  kind: 'query',
  input: Schema.Struct({ url: Schema.String }),
  output: Schema.Struct({ url: Schema.String, status: Schema.Number }),
})

const tools = definePlugin({
  id: 'tools',
  version: '1',
  operations: [threadsArchive, contextCompact, webFetch],
  setup: Effect.succeed([
    contribute(threadsArchive).impl({ name: 'echo', run: input => Effect.succeed({ id: input.thread, archivedAt: 1 }) }),
    // A compaction under the threshold changes nothing, which is the case PostCompact must not report.
    contribute(contextCompact).impl({ name: 'echo', run: input => Effect.succeed({ compacted: input.force === true }) }),
    contribute(webFetch).impl({ name: 'echo', run: input => Effect.succeed({ url: input.url, status: 200 }) }),
  ]),
})

const agent = agentCaller('coder', { scope: { thread: 't-1' }, correlationId: 'call-1' })
const asAgent = withInvocation(agent)

/** Each hook copies its stdin to one file named after its event, as `external-hooks.test.ts` keeps what a hook saw. */
const scripts = {
  'session-end.sh': ['/bin/cat > "$CLAUDE_PROJECT_DIR/end-$$.json"', '/bin/mv "$CLAUDE_PROJECT_DIR/end-$$.json" "$CLAUDE_PROJECT_DIR/SessionEnd.json"'],
  'post-compact.sh': [
    '/bin/cat > "$CLAUDE_PROJECT_DIR/compact-$$.json"',
    '/bin/mv "$CLAUDE_PROJECT_DIR/compact-$$.json" "$CLAUDE_PROJECT_DIR/PostCompact.json"',
  ],
  'web-fetch.sh': ['/bin/cat > "$CLAUDE_PROJECT_DIR/fetch-$$.json"', '/bin/mv "$CLAUDE_PROJECT_DIR/fetch-$$.json" "$CLAUDE_PROJECT_DIR/WebFetch.json"'],
} as const

const setup = () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'hooks-home-' })
    const project = yield* fs.makeTempDirectoryScoped({ prefix: 'hooks-project-' })
    for (const [name, lines] of Object.entries(scripts)) yield* fs.writeFileString(path.join(project, name), `${lines.join('\n')}\n`)
    yield* fs.writeFileString(
      path.join(home, 'hooks.json'),
      JSON.stringify({
        hooks: {
          SessionEnd: [{ hooks: [{ type: 'command', command: `/bin/sh ${project}/session-end.sh` }] }],
          PostCompact: [{ hooks: [{ type: 'command', command: `/bin/sh ${project}/post-compact.sh` }] }],
          PostToolUse: [{ matcher: 'WebFetch', hooks: [{ type: 'command', command: `/bin/sh ${project}/web-fetch.sh` }] }],
        },
      }),
    )
    const kernel = yield* makeKernel([tools, externalHooksPlugin({ home, project, projectTrusted: Effect.succeed(true), claudeHome: null })])

    return { kernel, project }
  })

/**
 * A forked observer owns the write (the kernel runs observers off the result path), so the assertion waits for the file
 * it writes. A write that never lands is an assertion failure that names the file, not a timeout.
 */
const eventually = <A, E, R>(read: Effect.Effect<A, E, R>, done: (value: A) => boolean, claim: string) =>
  read.pipe(
    Effect.repeat({ until: done, schedule: Schedule.spaced(Duration.millis(10)) }),
    Effect.timeoutOption(Duration.seconds(5)),
    Effect.flatMap(result => (Option.isSome(result) ? Effect.succeed(result.value) : Effect.sync(() => assert.fail(claim)))),
  )

const services = Layer.mergeAll(NodeServices.layer, SqlitePlatform.node({ filename: ':memory:' }))

// Each call spawns a real /bin/sh hook process (tens of milliseconds each on a loaded machine).
const spawning = 15_000

describe('external hooks: SessionEnd, PostCompact and the WebFetch matcher', () => {
  it.live(
    'SessionEnd observes threads.archive, PostCompact observes a compaction that changed something, and WebFetch selects web.fetch',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { kernel, project } = yield* setup()
        const at = (name: string) => path.join(project, name)
        const read = (name: string) =>
          Effect.gen(function* () {
            yield* eventually(fs.exists(at(name)), held => held, `${name} was never written by the hook`)

            return JSON.parse(yield* fs.readFileString(at(name)))
          })

        const listed = yield* kernel.invoke(hooksList, {})
        const each = (event: string) => listed.hooks.find(hook => hook.event === event)
        assert.deepStrictEqual(
          [
            [each('SessionEnd')?.status, each('SessionEnd')?.operations, each('SessionEnd')?.phases],
            [each('PostCompact')?.status, each('PostCompact')?.operations, each('PostCompact')?.phases],
            [each('PostToolUse')?.status, each('PostToolUse')?.operations, each('PostToolUse')?.phases],
          ],
          [
            ['active', ['threads.archive'], ['observe']],
            ['active', ['context.compact'], ['observe']],
            ['active', ['web.fetch'], ['finalize']],
          ],
        )

        yield* kernel.invoke(threadsArchive, { thread: 't-1' }).pipe(asAgent)
        const ended = yield* read('SessionEnd.json')
        assert.deepStrictEqual(
          { event: ended.hook_event_name, reason: ended.reason, session: ended.session_id },
          { event: 'SessionEnd', reason: 'other', session: 't-1' },
        )

        yield* kernel.invoke(contextCompact, { threadId: 't-1', force: true }).pipe(asAgent)
        const compacted = yield* read('PostCompact.json')
        assert.deepStrictEqual(
          { event: compacted.hook_event_name, trigger: compacted.trigger, session: compacted.session_id },
          { event: 'PostCompact', trigger: 'manual', session: 't-1' },
        )

        yield* kernel.invoke(webFetch, { url: 'https://example.com' }).pipe(asAgent)
        const fetched = yield* read('WebFetch.json')
        assert.deepStrictEqual(
          { event: fetched.hook_event_name, tool: fetched.tool_name, input: fetched.tool_input },
          { event: 'PostToolUse', tool: 'WebFetch', input: { url: 'https://example.com' } },
        )

        // A compaction that changed nothing is not a compact: the observer writes no file. There is no signal for a write
        // that never happens, so watch for the file over the window this same hook needed above, and fail only if it lands.
        yield* fs.remove(at('PostCompact.json'))
        yield* kernel.invoke(contextCompact, { threadId: 't-1' }).pipe(asAgent)
        const reappeared = yield* fs
          .exists(at('PostCompact.json'))
          .pipe(Effect.repeat({ until: held => held, schedule: Schedule.spaced(Duration.millis(10)) }), Effect.timeoutOption(Duration.millis(500)))
        assert.isTrue(Option.isNone(reappeared), 'an unchanged compaction reported PostCompact')
      }).pipe(Effect.scoped, Effect.provide(services)),
    spawning,
  )
})
