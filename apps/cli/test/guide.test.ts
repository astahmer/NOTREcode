import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, type Scope } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

// Three in-process `notre` boots, each loading the full CLI profile: 13 s on a machine at load average 40.
const boots = 60_000

describe('notre guide: where to start and how a profile layers', () => {
  live(
    'guide start names the setup command, guide profiles the profile commands, and the overview points at guide start',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })

        const start = yield* notre('guide', 'start')
        assert.isTrue(start.success, start.output)
        assert.include(start.stdout, 'notre setup')
        assert.include(start.stdout, 'notre -p "<prompt>"')
        assert.include(start.stdout, 'docs/start/quick-start.md')

        const profiles = yield* notre('guide', 'profiles')
        assert.isTrue(profiles.success, profiles.output)
        assert.include(profiles.stdout, 'notre profiles list')
        assert.include(profiles.stdout, 'defaults → installation → profile → project → thread')

        const overview = yield* notre('guide')
        assert.isTrue(overview.success, overview.output)
        assert.include(overview.stdout, 'notre guide start')
        // Every chapter there is, the ones the plugins declare included (77e2320fe8de made the list grow with them):
        // the overview names each, so this asks for the four a first reader needs rather than the whole list's order.
        const chapterLine = overview.stdout.split('\n').find(line => line.startsWith('Chapters:')) ?? ''
        for (const chapter of ['start', 'overview', 'profiles', 'threads']) assert.include(chapterLine.split(' '), chapter)
      }),
    boots,
  )

  live(
    'guide mcp gives the copyable stdio setup command, the help page and the discovery method',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })

        const mcp = yield* notre('guide', 'mcp')
        assert.isTrue(mcp.success, mcp.output)
        assert.include(mcp.stdout, 'claude mcp add notrecode -- notre mcp serve')
        assert.include(mcp.stdout, 'notre help mcp')
        assert.include(mcp.stdout, 'tools/list')
        assert.include(mcp.stdout, 'approval')

        const overview = yield* notre('guide')
        assert.isTrue(overview.success, overview.output)
        const chapterLine = overview.stdout.split('\n').find(line => line.startsWith('Chapters:')) ?? ''
        assert.include(chapterLine.split(' '), 'mcp')
      }),
    boots,
  )
})
