import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, type Scope } from 'effect'
import { writeDshHome } from '../../../plugins/sessions/test/dsh-fixtures.ts'
import { writeFixtureHome } from '../../../plugins/sessions/test/fixtures.ts'
import { runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

describe('notre sessions', () => {
  live(
    'sources start disabled; enable, index, search, show and import work on the fixture home',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* writeFixtureHome(dirs.home)
        const notre = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const replace = [
          [dirs.home, '<home>'],
          [dirs.project, '<project>'],
        ] as const

        const before = yield* notre(['sessions', 'sources'])
        assert.isTrue(before.success, before.output)
        assert.match(before.stdout, /^claude\tdisabled\t0 sessions\tnever indexed$/m)
        assert.match(before.stdout, /^notrecode\tenabled\t/m)

        for (const source of ['claude', 'codex', 'opencode', 'pi']) assert.isTrue((yield* notre(['sessions', 'enable', source])).success)
        const indexed = yield* notre(['sessions', 'index'])
        assert.include(indexed.stdout, 'scanned 4 · indexed 4 · unchanged 0 · removed 0 · unsupported 1 · failed 0')
        const again = yield* notre(['sessions', 'index'])
        assert.include(again.stdout, 'scanned 4 · indexed 0 · unchanged 4')

        const search = yield* notre(['sessions', 'search', 'login cookie'])
        assert.match(search.stdout, /^claude:claude-1\t.*\tFlaky login$/m)
        assert.isBelow(search.stdout.indexOf('claude:claude-1'), search.stdout.indexOf('codex:codex-1'))

        const show = yield* notre(['sessions', 'show', 'claude:claude-1'])
        assert.include(show.stdout, '[REDACTED:api-key]')
        assert.notInclude(show.stdout, 'sk-ant-abcdefghij')

        const imported = yield* notre(['sessions', 'import', 'codex:codex-1'])
        assert.match(imported.stdout, /^imported codex:codex-1 as thread \S+: Add rate limiting to the login endpoint$/m)

        const json = yield* notre(['sessions', 'search', 'rollbacks', '--json'])
        assert.strictEqual(JSON.parse(json.stdout).hits[0].session.id, 'pi:pi-1')

        yield* recordOutput({ directory: 'apps/cli/artifacts', name: 'sessions-sources', command: 'notre sessions sources', text: before.output, replace })
        yield* recordOutput({ directory: 'apps/cli/artifacts', name: 'sessions-index', command: 'notre sessions index', text: indexed.output, replace })
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'sessions-search',
          command: "notre sessions search 'login cookie'",
          text: search.output,
          replace,
        })
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'sessions-show',
          command: 'notre sessions show claude:claude-1',
          text: show.output,
          replace,
        })
        const threadId = /as thread (\S+):/u.exec(imported.stdout)?.[1] ?? '<thread>'
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'sessions-import',
          command: 'notre sessions import codex:codex-1',
          text: imported.output,
          replace: [...replace, [threadId, '<thread>']],
        })
      }),
    20_000,
  )

  live(
    'a thread made now is searchable by its title, and an empty search names the index command',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const notre = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const replace = [
          [dirs.home, '<home>'],
          [dirs.project, '<project>'],
        ] as const
        // Nothing is indexed here: the empty state says what to run, in the words the person types.
        const empty = yield* notre(['sessions', 'search', 'nothing-ever-indexed'])
        assert.isTrue(empty.success, empty.output)
        assert.include(empty.stdout, 'notre sessions index')
        // A thread created a moment ago is in the archive: its title is searchable with no index pass.
        const created = yield* notre(['threads', 'new', 'Sticky scroll headers', '--json'])
        assert.isTrue(created.success, created.output)
        const found = yield* notre(['sessions', 'search', 'sticky scroll'])
        assert.match(found.stdout, /^notrecode:\S+\t.*\tSticky scroll headers$/m)
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'sessions-search-empty',
          command: "notre sessions search 'nothing-ever-indexed'",
          text: empty.output,
          replace,
        })
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'sessions-search-new-thread',
          command: "notre sessions search 'sticky scroll'",
          text: found.output,
          replace,
        })
      }),
    // Three CLI calls, each booting its own kernel, on a host other suites share: 20 s is tight under load.
    60_000,
  )

  live(
    'dsh-list and dsh-get read DSH’s own sessions once sessions.dshLive is on, and name the setting while it is off',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* writeDshHome(dirs.home)
        const notre = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const replace = [
          [dirs.home, '<home>'],
          [dirs.project, '<project>'],
        ] as const
        assert.isTrue((yield* notre(['plugins', 'enable', 'sessions'])).success)
        const off = yield* notre(['sessions', 'dsh-list'])
        assert.isFalse(off.success)
        assert.include(off.failure?.hint ?? '', 'notre config set sessions.dshLive true')

        assert.isTrue((yield* notre(['config', 'set', 'sessions.dshLive', 'true'])).success)
        const listed = yield* notre(['sessions', 'dsh-list'])
        assert.isTrue(listed.success, listed.output)
        assert.match(listed.stdout, /^dsh:session-fixture-1\t.*\tworking · List the files$/m)
        assert.isBelow(listed.stdout.indexOf('dsh:session-fixture-1'), listed.stdout.indexOf('dsh:session-fixture-2'))
        assert.notInclude(listed.stdout, 'a subagent', 'subagent sessions stay under their parent')
        const one = yield* notre(['sessions', 'dsh-get', 'dsh:session-fixture-1'])
        assert.include(one.stdout, 'http://127.0.0.1:3080/?thread=session-fixture-1')

        yield* recordOutput({ directory: 'apps/cli/artifacts', name: 'sessions-dsh-list', command: 'notre sessions dsh-list', text: listed.output, replace })
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'sessions-dsh-get',
          command: 'notre sessions dsh-get dsh:session-fixture-1',
          text: one.output,
          replace,
        })
      }),
    20_000,
  )
})
