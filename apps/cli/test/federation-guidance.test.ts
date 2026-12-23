import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { presentation } from '@notrecode/cli-plugin/presentation'
import { Effect, FileSystem, Path, type Scope } from 'effect'
import { runCliIn, runMainIn } from '@notrecode/cli-testing'
import { type Scratch, scratch, sharingScratch } from '@notrecode/cli-testing/scratch'

/**
 * Turning federation on, and sharing a thread once it is: the refusals must name this installation's own home (not a
 * hardcoded `~/.notrecode`), the command that turns the switch on, and how the other person gets the id `--with` wants.
 * Likewise a thread shared with no organization has to name the next step (QA 2026-11-26, C4).
 */

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** What the binary prints: stdout and stderr, then the failure and hint `main` renders for it. */
const run = (dirs: Scaffold, args: ReadonlyArray<string>) =>
  Effect.map(runCliIn({ home: dirs.home, project: dirs.project, args }), result => ({
    ...result,
    text: `${result.output}${result.failure === undefined ? '' : `error: ${result.failure.message}\nhint: ${result.failure.hint}\n`}`,
  }))

type Scaffold = Scratch

/** Federation on, so a command reaches its own checks instead of stopping at the switch. */
const federationOn = (dirs: Scaffold) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.writeFileString(
      path.join(dirs.home, 'config.json'),
      JSON.stringify({ plugins: { builtin: { federation: { enabled: true, config: { publicUrl: 'http://127.0.0.1:4999' } } } } }),
    )
  })

describe('the federation refusal guides instead of naming a JSON edit', () => {
  live(
    'notre federation id and threads remote list name the real home and how to turn it on',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        for (const args of [
          ['federation', 'id'],
          ['threads', 'remote', 'list'],
        ]) {
          const refused = yield* run(dirs, args)
          assert.isFalse(refused.success, `notre ${args.join(' ')} is refused while federation is off`)
          assert.include(refused.text, 'notre plugins enable federation', refused.text)
          assert.include(refused.text, dirs.home, 'the real home is named, not ~/.notrecode')
          assert.notInclude(refused.text, '~/.notrecode/config.json', refused.text)
          assert.include(refused.text, 'notre federation id', 'the teammate gets their id from this command')
        }
      }),
    60_000,
  )

  live(
    'notre threads share with no organization gives the next step',
    () =>
      Effect.gen(function* () {
        const dirs = yield* sharingScratch
        const created = yield* run(dirs, ['threads', 'new', 'Share me'])
        assert.isTrue(created.success, created.output)
        const thread = created.stdout.trim().split('\n')[0] ?? ''
        const shared = yield* run(dirs, ['threads', 'share', thread])
        assert.isTrue(shared.success, shared.output)
        assert.include(shared.output, 'notre orgs create', shared.output)
      }),
    // Three CLI boots: create, share, and the runtime each one opens.
    60_000,
  )
})

/**
 * Pairing and sharing both hand a person a value from somewhere else — an invitation another installation printed, a
 * relay this one is not connected through. A refusal about either leads to a runnable command: where a good value comes
 * from, and the command that turns the missing half on. Never a config key to hand-edit, and never the generic usage
 * fallback (golden rule 11, O4/O6).
 */
describe('a pairing refusal names the next runnable command', () => {
  live(
    'an invitation that is not JSON is refused as an invitation, naming where a good one comes from',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* federationOn(dirs)
        const refused = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['accept', 'not json'] })
        assert.notStrictEqual(refused.exitCode, 0, '`not json` is not an invitation')
        assert.strictEqual(refused.stdout, '', 'a refusal is stderr only')
        assert.strictEqual(refused.exitCode, 1)
        assert.include(refused.stderr, 'the invitation is not readable JSON from another installation', refused.stderr)
        assert.include(refused.stderr, 'notre share', 'the hint says which command prints a good one')
        assert.notInclude(refused.stderr, '`notre ops`', 'never the generic usage fallback for a value, not a command')
      }),
    60_000,
  )

  live(
    'a relay that is off names the commands that turn it on, not settings to hand-edit',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const refused = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['devices', 'list'] })
        assert.notStrictEqual(refused.exitCode, 0, 'the relay is off in a fresh home')
        assert.strictEqual(refused.stdout, '', 'a refusal is stderr only')
        assert.strictEqual(refused.exitCode, 1)
        assert.include(refused.stderr, 'the relay is not enabled in this installation', refused.stderr)
        assert.include(refused.stderr, 'notre plugins enable relay')
        assert.include(refused.stderr, 'notre config set relay.url', 'the URL is a command, not a key to edit')
        assert.notInclude(refused.stderr, 'relay.url (wss')
        assert.notInclude(refused.stderr, 'relay.appUrl (https', 'no config file to hand-edit')
      }),
    60_000,
  )
})

/**
 * The facts a person copies out of a pairing, as the vocabulary in `@notrecode/cli-plugin/presentation` prints them: the
 * did and the url stay the first two lines (a script reads them there), and the two facts that qualify them follow as one
 * `keyValues` block; a share keeps stdout to the invitation alone so `notre share … > invitation.json` still works, and the
 * handover it prints is a `next:` line inside the terminal's 80 columns (CLI output, second pass).
 */
describe('a pairing reads as aligned facts and one next step', () => {
  live(
    'notre federation id keeps the did first, then prints the switch and the peers as one block',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* federationOn(dirs)
        const identity = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['federation', 'id'] })
        assert.isTrue(identity.success, identity.output)
        const lines = identity.stdout.trimEnd().split('\n')
        assert.match(lines[0] ?? '', /^did:key:z/u, 'the did is line one, where every script reads it')
        assert.strictEqual(lines[1], 'http://127.0.0.1:4999', 'the published url is line two, whole')
        assert.deepStrictEqual(lines.slice(2), ['enabled true'])
        for (const line of lines) assert.isAtMost(presentation.cellWidth(line), 80, line)
        // `--json` is the operation's own result, unchanged by the human layout.
        const json = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['federation', 'id', '--json'] })
        assert.isTrue(json.success, json.output)
        assert.deepStrictEqual(Object.keys(JSON.parse(json.stdout)), ['did', 'url'])
      }),
    60_000,
  )

  live(
    'notre share keeps stdout to the invitation and prints the handover as a next step inside 80 cells',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* federationOn(dirs)
        const created = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'new', 'hand over'] })
        assert.isTrue(created.success, created.output)
        const thread = created.stdout.trim().split('\n')[0] ?? ''
        const identity = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['federation', 'id'] })
        const did = identity.stdout.trim().split('\n')[0] ?? ''
        const shared = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['share', thread, '--with', did] })
        assert.isTrue(shared.success, shared.output)
        // Redirecting stdout gets the invitation and nothing else: the handover is a diagnostic.
        const stdout = shared.stdout.trimEnd().split('\n')
        assert.strictEqual(stdout.length, 1, shared.stdout)
        assert.include(stdout[0] ?? '', 'notre://')
        const handover = shared.stderr.trimEnd().split('\n')
        // The resource id is one line of its own, whole; the block below it qualifies the handover, and the last line is the
        // one command the other side runs (a value too wide for the column wraps under it).
        assert.match(handover[0] ?? '', /^notre:\/\/[A-Za-z0-9]+\/thread\/[0-9a-f-]{36}$/u, 'the resource id is whole, on one line')
        const keys = handover.map(line => /^(grantee|operations|expires|next:)/u.exec(line)?.[1]).filter(key => key !== undefined)
        assert.deepStrictEqual(keys, ['grantee', 'operations', 'expires', 'next:'])
        assert.match(handover.at(-1) ?? '', /^next: notre accept /u)
        // The id line is allowed to run past the width (cutting it is worse); everything else fits the 80 columns a phone
        // terminal gives the CLI.
        for (const line of handover.slice(1)) assert.isAtMost(presentation.cellWidth(line), 80, line)
      }),
    90_000,
  )
})
