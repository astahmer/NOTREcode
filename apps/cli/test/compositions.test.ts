import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { type CliResult, runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch } from '@notrecode/cli-testing/scratch'

const Explanation = Schema.fromJsonString(
  Schema.Struct({
    steps: Schema.Array(Schema.Struct({ contribution: Schema.String, placedBy: Schema.Array(Schema.String) })),
    skipped: Schema.Array(Schema.Struct({ contribution: Schema.String, why: Schema.String })),
  }),
)
/** The step a composition contributed: `admit` and `around` steps that a plugin owns come before it in the plan. */
const contributed = (
  plan: { readonly steps: ReadonlyArray<{ readonly contribution: string; readonly placedBy: ReadonlyArray<string> }> },
  contribution: string,
) => plan.steps.find(step => step.contribution === contribution)

const Proposal = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))
const Hooks = Schema.fromJsonString(Schema.Struct({ hooks: Schema.Array(Schema.Struct({ id: Schema.String, status: Schema.String, event: Schema.String })) }))

describe('notre operations configure and notre compositions: configuring operations from the command line', () => {
  it.live(
    'configure reorders and disables, explain shows it, history and diff list it, a proposal is approved, rollback restores',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const replace = [
          [dirs.home, '<home>'],
          [dirs.project, '<project>'],
        ] as const
        const record = (name: string, args: ReadonlyArray<string>, result: CliResult, extra: ReadonlyArray<readonly [string, string]> = []) =>
          recordOutput({
            directory: 'apps/cli/artifacts',
            name,
            command: extra.reduce(
              (text, [from, to]) => text.replaceAll(from, to),
              `notre ${args.map(arg => (/[\s"]/u.test(arg) ? `'${arg}'` : arg)).join(' ')}`,
            ),
            text: `${result.output}${result.failure === undefined ? '' : `error: ${result.failure.message}\nhint: ${result.failure.hint}\n[exit ${result.exitCode}]\n`}`,
            replace: [...replace, ...extra],
          })
        const explain = (operation: string) =>
          Effect.flatMap(notre('operations', 'explain', '--operation', operation, '--json'), result => Schema.decodeUnknownEffect(Explanation)(result.stdout))

        const configureArgs = [
          'operations',
          'configure',
          '--changes',
          JSON.stringify([
            { contribution: 'reviews/review-comments', band: 'policy' },
            { contribution: 'inbox/mentions', enabled: false, reason: 'quiet week' },
          ]),
          '--message',
          'review comments first, no mention pings',
        ]
        const configured = yield* notre(...configureArgs)
        assert.isTrue(configured.success, configured.output)
        assert.match(configured.stdout, /^composition v1 · generation \d+$/mu)
        assert.include(configured.stdout, 'prepare  reviews/review-comments  (arranged:composition store v1, band:policy')
        assert.include(configured.stdout, 'skipped  inbox/mentions: disabled by composition store v1: quiet week')
        yield* record('compositions-configure', configureArgs, configured)

        // A new process reads the stored composition: the arrangement survives a restart. The plan lists its first step
        // first, and an `admit` guard another plugin owns (`members/admit-messages.send`) is that step: the arranged one
        // is found by name, not by position.
        const plan = yield* explain('messages.send')
        assert.strictEqual(contributed(plan, 'reviews/review-comments')?.placedBy[0], 'arranged:composition store v1')
        assert.deepInclude(plan.skipped, { contribution: 'inbox/mentions', why: 'disabled by composition store v1: quiet week' })

        const history = yield* notre('compositions', 'history')
        assert.match(history.stdout, /^v1\s+human:\S+\s+2\s+review comments first, no mention pings$/mu)
        yield* record('compositions-history', ['compositions', 'history'], history)
        const diff = yield* notre('compositions', 'diff', '--from', '0')
        assert.include(diff.stdout, 'contributions.inbox/mentions@*.enabled: null → false')
        yield* record('compositions-diff', ['compositions', 'diff', '--from', '0'], diff)
        const resolved = yield* notre('compositions', 'resolve')
        assert.include(resolved.stdout, '    band = "policy"  ← store v1')
        yield* record('compositions-resolve', ['compositions', 'resolve'], resolved)

        const invalid = yield* notre('operations', 'configure', '--changes', JSON.stringify([{ contribution: 'inbox/mentions', band: 'policy' }]))
        assert.isFalse(invalid.success)
        assert.include(invalid.failure?.message ?? '', 'only prepare, around and finalize take a band')
        yield* record(
          'compositions-configure-invalid',
          ['operations', 'configure', '--changes', JSON.stringify([{ contribution: 'inbox/mentions', band: 'policy' }])],
          invalid,
        )

        const proposeArgs = [
          'compositions',
          'propose',
          '--reason',
          'mentions are useful again',
          '--changes',
          JSON.stringify([{ contribution: 'inbox/mentions', reset: true }]),
        ]
        const proposed = yield* notre(...proposeArgs, '--json')
        assert.isTrue(proposed.success, proposed.output)
        const id = (yield* Schema.decodeUnknownEffect(Proposal)(proposed.stdout)).id
        const shown = yield* notre('compositions', 'proposals')
        assert.match(shown.stdout, new RegExp(`^${id}\\s+pending`, 'mu'))
        yield* record('compositions-proposals', ['compositions', 'proposals'], shown, [[id, '<proposal>']])
        const approveArgs = ['compositions', 'approve', id, '--yes']
        const approved = yield* notre(...approveArgs)
        assert.isTrue(approved.success, approved.output)
        assert.match(approved.stdout, /approved by human:\S+: composition v2/u)
        yield* record('compositions-approve', approveArgs, approved, [[id, '<proposal>']])
        assert.isFalse((yield* explain('messages.send')).skipped.some(each => each.contribution === 'inbox/mentions'))

        const rollbackArgs = ['compositions', 'rollback', '--to', '0', '--yes']
        const rolled = yield* notre(...rollbackArgs)
        assert.isTrue(rolled.success, rolled.output)
        assert.include(rolled.stdout, 'restored v0 as v3')
        yield* record('compositions-rollback', rollbackArgs, rolled)
        // Rolled back, the step the composition had arranged is back in its own place: prepare artifacts/store-attachments
        // is listed again, and nothing is placed by the rolled-back composition.
        const restored = yield* explain('messages.send')
        assert.isDefined(contributed(restored, 'artifacts/store-attachments'))
        assert.isFalse(restored.steps.some(step => step.placedBy.some(reason => reason.startsWith('arranged:'))))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // About a dozen in-process boots of the full CLI profile, each building one generation after a configure.
    60_000,
  )

  it.live(
    'a Claude Code PreToolUse hook from .claude/settings.json waits for approval, then blocks the tool call',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const record = (name: string, args: ReadonlyArray<string>, result: CliResult, extra: ReadonlyArray<readonly [string, string]> = []) =>
          recordOutput({
            directory: 'apps/cli/artifacts',
            name,
            command: extra.reduce(
              (text, [from, to]) => text.replaceAll(from, to),
              `notre ${args.map(arg => (/[\s"]/u.test(arg) ? `'${arg}'` : arg)).join(' ')}`,
            ),
            text: `${result.output}${result.failure === undefined ? '' : `error: ${result.failure.message}\nhint: ${result.failure.hint}\n[exit ${result.exitCode}]\n`}`,
            replace: [[dirs.home, '<home>'], [dirs.project, '<project>'], ...extra],
          })
        // Every caller's tool calls run the hooks here (a person's `notre ops run` is the tool call), not only agents'.
        yield* fs.writeFileString(
          path.join(dirs.home, 'config.json'),
          JSON.stringify({ plugins: { builtin: { 'external-hooks': { config: { sources: ['claude'], participants: 'all' } } } } }),
        )
        // An unmodified Claude Code hook: reads the event JSON on stdin, exit 2 blocks with stderr as the reason.
        yield* fs.writeFileString(
          path.join(dirs.project, 'guard.sh'),
          [
            'input=$(/bin/cat)',
            'case "$input" in',
            '  *\'"tool_name":"Bash"\'*DROP*) echo "DROP statements are blocked by the team hook" >&2; exit 2;;',
            'esac',
            'exit 0',
            '',
          ].join('\n'),
        )
        yield* fs.makeDirectory(path.join(dirs.project, '.claude'))
        yield* fs.writeFileString(
          path.join(dirs.project, '.claude', 'settings.json'),
          JSON.stringify({
            permissions: { allow: ['Bash(ls:*)'] },
            hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `/bin/sh ${path.join(dirs.project, 'guard.sh')}` }] }] },
          }),
        )
        // A project whose .claude/ declares hooks loads them only once it is trusted; each hook still needs its approval.
        const untrusted = yield* notre('hooks', 'list')
        assert.isTrue(untrusted.success, untrusted.output)
        assert.include(untrusted.output, 'notre trust grant')
        const trusted = yield* notre('trust', '--yes')
        assert.isTrue(trusted.success, trusted.output)
        const pending = yield* notre('hooks', 'list')
        assert.isTrue(pending.success, pending.output)
        const hooks = yield* Effect.flatMap(notre('hooks', 'list', '--json'), result => Schema.decodeUnknownEffect(Hooks)(result.stdout))
        const id = hooks.hooks[0]?.id ?? ''
        assert.deepStrictEqual(
          hooks.hooks.map(hook => [hook.status, hook.event]),
          [['pending', 'PreToolUse']],
        )
        assert.include(pending.stdout, `${id}  pending     PreToolUse Bash → shell.run (admit+prepare)`)
        yield* record('hooks-list-pending', ['hooks', 'list'], pending, [[id, '<hook>']])

        const call = ['ops', 'run', 'shell.run', JSON.stringify({ command: 'echo DROP TABLE users' })]
        const beforeApproval = yield* notre(...call)
        assert.isTrue(beforeApproval.success, 'a pending hook does not run')

        const approveArgs = ['hooks', 'approve', id, '--yes']
        const approved = yield* notre(...approveArgs)
        assert.isTrue(approved.success, approved.output)
        yield* record('hooks-approve', approveArgs, approved, [[id, '<hook>']])

        const blocked = yield* notre(...call)
        assert.isFalse(blocked.success)
        assert.include(blocked.failure?.message ?? '', 'DROP statements are blocked by the team hook')
        yield* record('hooks-blocked', call, blocked, [[id, '<hook>']])
        const allowed = yield* notre('ops', 'run', 'shell.run', JSON.stringify({ command: 'echo hello' }))
        assert.isTrue(allowed.success, allowed.output)
        assert.include(allowed.stdout, 'hello')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Five in-process boots of the full CLI profile plus real /bin/sh hook processes.
    60_000,
  )
})
