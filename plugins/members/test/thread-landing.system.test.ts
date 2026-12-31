import { assert, describe, it } from '@effect/vitest'
import { contributeEach, Verdict } from '@notrecode/kernel/contribution'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { runChild } from '@notrecode/kernel-test/child'
import { definePlugin } from '@notrecode/kernel/plugin'
import { builtin } from '@notrecode/runtime'
import { Effect, FileSystem, Option, Path, Schema, Stream } from 'effect'
import { alice, bob, boot, dave, root, sceneWith } from './thread-scene.ts'

/**
 * A member's landing goes through the queue once they may approve in the thread: the queue rebases and lands as itself,
 * so the entry of one person never needs the rights of the next one in the line. Real git, one repository.
 */
const landing = new Set(['workspaces.stack', 'workspaces.stackLand', 'workspaces.stackDrop', 'workspaces.integrate'])
const Entry = Schema.Struct({ id: Schema.String, thread: Schema.String, status: Schema.String, note: Schema.NullOr(Schema.String) })
const decodeEntry = Schema.decodeUnknownEffect(Entry)
const Info = Schema.Struct({ project: Schema.String })
const Made = Schema.Struct({ path: Schema.String })
const settled = new Set(['landed', 'refused', 'failed', 'conflicted', 'skipped', 'cancelled'])

const git = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.flatMap(runChild({ command: 'git', args, cwd }), run =>
    run.exitCode === 0 ? Effect.void : Effect.die(new Error(`git ${args.join(' ')}: ${run.stderr}`)),
  )

describe('a landing through the queue', () => {
  it.live(
    'lands the work of two people, each entry admitted for its own person and landed by the queue itself',
    () => {
      const callers = new Set<string>()
      const watching = builtin({
        id: 'landing-callers',
        description: 'Remembers who rebases and lands.',
        enabledByDefault: true,
        config: Schema.Struct({}),
        plugins: () => [
          definePlugin({
            id: 'landing-callers',
            version: '1.0.0',
            setup: Effect.succeed([
              contributeEach({
                select: operation => landing.has(operation.id),
                build: () => ({
                  phase: 'admit',
                  name: 'landing-callers',
                  guard: () =>
                    Effect.map(CurrentInvocation, ({ participant }) => {
                      callers.add(participant.id)
                      return Verdict.allow
                    }),
                }),
              }),
            ]),
          }),
        ],
      })
      return boot(
        Effect.gen(function* () {
          const { kernel, read, said, secret, shared } = yield* sceneWith(({ read: ask }) =>
            Effect.gen(function* () {
              const { project } = yield* ask(root, 'runtime.info').pipe(Effect.flatMap(Schema.decodeUnknownEffect(Info)))
              for (const args of [
                ['init', '-b', 'main'],
                // The snapshots commit as whoever this repository names, on a machine that names nobody as well.
                ['config', 'user.name', 't'],
                ['config', 'user.email', 't@example.invalid'],
                ['config', 'commit.gpgsign', 'false'],
                ['commit', '--allow-empty', '-m', 'chore: base'],
              ])
                yield* git(project, args)
            }),
          )
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const prepared = [
            { who: alice, thread: secret.id, file: 'secret.txt' },
            { who: dave, thread: shared.id, file: 'shared.txt' },
          ]
          for (const { who, thread, file } of prepared) {
            const made = yield* read(who, 'workspaces.create', { thread }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Made)))
            yield* fs.writeFileString(path.join(made.path, file), file)
            yield* read(who, 'workspaces.snapshot', { thread, message: `feat: ${file}` })
          }
          assert.strictEqual(yield* said(bob, 'landing.enqueue', { thread: shared.id }), 'OperationDenied')
          assert.strictEqual(yield* said(dave, 'landing.enqueue', { thread: secret.id }), 'OperationDenied')
          for (const { who, thread } of prepared) assert.include(yield* said(who, 'landing.enqueue', { thread }), thread)
          for (const { who, thread } of prepared) {
            const last = yield* kernel.streamEncoded('integrations.watch', { thread }).pipe(
              Stream.mapEffect(entry => decodeEntry(entry)),
              Stream.takeUntil(({ status }) => settled.has(status)),
              Stream.runLast,
              withInvocation(who),
              Effect.map(Option.getOrThrow),
            )
            assert.strictEqual(last.status, 'landed', last.note ?? '')
            for (const operation of ['integrations.cancel', 'integrations.retry']) {
              assert.strictEqual(yield* said(bob, operation, { id: last.id }), 'OperationDenied')
              assert.strictEqual((yield* said(dave, operation, { id: last.id })) === 'OperationDenied', thread === secret.id)
              assert.strictEqual(yield* said(who, operation, { id: last.id }), 'OperationFailed', 'the operation itself says it has landed')
            }
          }
          assert.deepStrictEqual([...callers], ['service:integrations'])
        }),
        { inProject: true, own: [watching] },
      )
    },
    // Real git and a queue run for two entries.
    60_000,
  )
})
