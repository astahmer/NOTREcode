import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeNodeHttpServer } from '@notrecode/transport'
import { Effect, FileSystem, Path, Schema, type Scope } from 'effect'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { DiscoverAnswer, DiscoverListing } from '../src/cli/discover.ts'
import { type CliResult, runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'

/**
 * `notre plugins discover` reads `plugins.catalog` (marketplace-plan D2, chunk M5): the built-ins the build carries, this
 * installation's own switches, and the plugins only the public catalog lists, each with the one command that comes next.
 * Every case drives the real CLI on a scratch home whose index is a static `notrecode.catalog.json` served on a local port, so what
 * it prints is what a person reads and nothing reaches the network.
 */

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout = 90_000) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** One release only the index lists, unsigned: the row a person installs from. */
const index = {
  version: 1,
  plugins: [
    {
      id: 'linear-sync',
      name: 'Linear sync',
      description: 'Mirror Linear issues into the backlog.',
      pitch: 'Your Linear issues, mirrored into the backlog both ways.',
      source: 'npm:notrecode-linear-sync@1.2.0',
      version: '1.2.0',
      integrity: 'sha256-2222222222222222222222222222222222222222222222222222222222222222',
      tags: ['integrations'],
      features: [{ id: 'mirror', title: 'Mirror issues', summary: 'Two-way sync of titles, states and comments.', surfaces: ['web', 'cli'] }],
    },
  ],
}

/** A home whose public catalog is `notrecode.catalog.json` on a local port, with reviews switched off by this installation. */
const installation = (dirs: Scratch) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const server = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
    yield* server.serve(Effect.succeed(HttpServerResponse.text(JSON.stringify(index), { contentType: 'application/json' })))
    yield* fs.writeFileString(
      path.join(dirs.home, 'config.json'),
      `${JSON.stringify({
        plugins: {
          builtin: {
            reviews: { enabled: false },
            'plugin-manager': { config: { catalog: { sources: [{ url: `${HttpServer.formatAddress(server.address)}/notrecode.catalog.json` }] } } },
          },
        },
      })}\n`,
    )
  })

const run = (dirs: Scratch, args: ReadonlyArray<string>): Effect.Effect<CliResult> => runCliIn({ home: dirs.home, project: dirs.project, args })

describe.concurrent('notre plugins discover', () => {
  live('lists built-ins with this installation’s switch and the index’s plugins, filters by every word, and prints one plugin’s page', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* installation(dirs)

      const every = yield* run(dirs, ['plugins', 'discover'])
      assert.isTrue(every.success, every.output)
      for (const line of every.stdout.trimEnd().split('\n')) assert.isAtMost(line.length, 80, `a row fits a pipe's 80 columns: ${line}`)
      assert.match(every.stdout, /^○ reviews +off /mu, `the installation turned reviews off: ${every.stdout.slice(0, 400)}`)
      assert.match(every.stdout, /^\+ linear-sync +get +Your Linear issues/mu)
      assert.match(every.stderr, /\d+ of \d+ on, 1 in the catalogs/u)

      const matched = yield* run(dirs, ['plugins', 'discover', 'linear two-way'])
      assert.isTrue(matched.success, matched.output)
      assert.strictEqual(matched.stdout.trimEnd().split('\n').length, 1, matched.output)

      const off = yield* run(dirs, ['plugins', 'discover', 'reviews'])
      assert.isTrue(off.success, off.output)
      assert.include(off.stdout, 'next      notre plugins enable reviews')
      assert.include(off.stdout, 'source    built in')

      const remote = yield* run(dirs, ['plugins', 'discover', 'linear-sync'])
      assert.isTrue(remote.success, remote.output)
      assert.include(remote.stdout, '+ Linear sync (linear-sync) 1.2.0 · get')
      assert.include(remote.stdout, 'signature unsigned')
      assert.include(remote.stdout, 'mirror  Mirror issues: Two-way sync')
      assert.include(
        remote.stdout,
        'next      notre plugins add npm:notrecode-linear-sync@1.2.0 --expected-integrity sha256-2222222222222222222222222222222222222222222222222222222222222222',
      )

      const nothing = yield* run(dirs, ['plugins', 'discover', 'codegen'])
      assert.isTrue(nothing.success, nothing.output)
      assert.include(nothing.stdout, 'no plugin matches "codegen"')
      assert.include(nothing.stderr, 'notre plugins add <source>')

      const line = (command: string, result: CliResult) => [`$ ${command}`, ...(result.output.trimEnd() === '' ? [] : [result.output.trimEnd()])].join('\n')
      const head = (result: CliResult, count: number) => {
        const lines = result.stdout.trimEnd().split('\n')
        return { ...result, output: `${lines.slice(0, count).join('\n')}\n  …\n${result.stderr}` }
      }
      yield* recordOutput({
        directory: 'apps/cli/artifacts',
        name: 'plugins-discover',
        command: 'notre plugins discover (one session: every plugin, a query, a built-in turned off, an index plugin, no match)',
        text: [
          line('notre plugins discover   # head only; reviews turned off here, linear-sync from the public catalog', head(every, 6)),
          line('notre plugins discover linear two-way', matched),
          line('notre plugins discover reviews', off),
          line('notre plugins discover linear-sync', remote),
          line('notre plugins discover codegen', nothing),
        ].join('\n\n'),
        replace: [
          [dirs.home, '<home>'],
          [dirs.project, '<project>'],
        ],
      })
    }),
  )

  live('--json is one stable shape for the list and one for a plugin', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* installation(dirs)
      const listed = yield* run(dirs, ['plugins', 'discover', '--json'])
      assert.isTrue(listed.success, listed.output)
      const listing = Schema.decodeUnknownSync(Schema.fromJsonString(DiscoverListing))(listed.stdout)
      assert.strictEqual(listing.sources[0]?.state, 'fresh')
      assert.strictEqual(listing.sources[0]?.releases, 1)
      assert.deepInclude(
        listing.entries.find(row => row.id === 'linear-sync'),
        { state: 'available', kind: 'index', signature: 'unsigned' },
      )
      assert.strictEqual(listing.entries.find(row => row.id === 'reviews')?.state, 'off')

      const one = yield* run(dirs, ['plugins', 'discover', 'linear-sync', '--json'])
      assert.isTrue(one.success, one.output)
      const answer = Schema.decodeUnknownSync(Schema.fromJsonString(DiscoverAnswer))(one.stdout)
      assert.deepStrictEqual(answer.entry.next, {
        command:
          'notre plugins add npm:notrecode-linear-sync@1.2.0 --expected-integrity sha256-2222222222222222222222222222222222222222222222222222222222222222',
        why: 'the catalog 127.0.0.1 lists it and this installation does not have it',
      })
    }),
  )

  live('`notre plugins catalog sources` lists every catalog source with its state, and add-source and remove-source change the list', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const server = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
      // A second registry that answers: it lists the team's plugin again and one this installation does not have.
      const next = { version: 1, plugins: [...index.plugins, { ...index.plugins[0], id: 'jira-sync', name: 'Jira sync', source: 'npm:jira-sync@1.0.0' }] }
      // A version 2 registry: one release names a subdirectory, and a pack is listed beside the plugins.
      const v2 = {
        version: 2,
        plugins: [{ ...index.plugins[0], id: 'mono', name: 'Mono', path: 'plugins/mono' }],
        packs: [{ id: 'team-pack', name: 'Team pack', description: 'Our review setup.', source: 'github:ada/packs#v1', version: '1.0.0' }],
      }
      yield* server.serve(
        Effect.map(HttpServerRequest.HttpServerRequest, request =>
          request.url.startsWith('/down/')
            ? HttpServerResponse.text('down', { status: 503 })
            : HttpServerResponse.text(JSON.stringify(request.url.startsWith('/v2/') ? v2 : request.url.startsWith('/next/') ? next : index), {
                contentType: 'application/json',
              }),
        ),
      )
      const host = HttpServer.formatAddress(server.address)
      yield* fs.writeFileString(
        path.join(dirs.home, 'config.json'),
        `${JSON.stringify({ plugins: { builtin: { 'plugin-manager': { config: { catalog: { sources: [{ url: `${host}/team/notrecode.catalog.json`, name: 'team' }] } } } } } })}\n`,
      )

      const added = yield* run(dirs, ['plugins', 'catalog', 'add-source', `${host}/down/notrecode.catalog.json`, '--name', 'mirror'])
      assert.isTrue(added.success, added.output)
      // Preview first: what the address lists, what is new here, and what an earlier source already provides.
      const preview = yield* run(dirs, ['plugins', 'catalog', 'check-source', `${host}/next/notrecode.catalog.json`])
      assert.isTrue(preview.success, preview.output)
      assert.match(preview.stdout, /^● fresh 2 plugins/mu)
      assert.include(preview.stdout, '+ Jira sync (jira-sync)')
      assert.include(preview.stdout, '= Linear sync (linear-sync) already here or listed earlier')
      assert.include(preview.stderr, 'notre plugins catalog add-source <url> adds it')
      const listed = yield* run(dirs, ['plugins', 'catalog', 'sources'])
      assert.isTrue(listed.success, listed.output)
      assert.match(listed.stdout, /^● team +fresh +1 plugins/mu)
      assert.match(listed.stdout, /^○ mirror +unreachable +0 plugins/mu)
      // One source fetched again, not every source: the positional names it and --refresh bypasses its age.
      const refreshed = yield* run(dirs, ['plugins', 'catalog', 'sources', 'team', '--refresh'])
      assert.isTrue(refreshed.success, refreshed.output)
      assert.match(refreshed.stdout, /^● team +fresh +1 plugins/mu)
      const removed = yield* run(dirs, ['plugins', 'catalog', 'remove-source', 'mirror'])
      assert.isTrue(removed.success, removed.output)
      const after = yield* run(dirs, ['plugins', 'catalog', 'sources'])
      assert.notInclude(after.stdout, 'mirror')

      // A version 2 registry lists its pack beside the plugins, and the release carries the path it installs from.
      yield* run(dirs, ['plugins', 'catalog', 'add-source', `${host}/v2/notrecode.catalog.json`, '--name', 'v2'])
      const packed = yield* run(dirs, ['plugins', 'catalog'])
      assert.isTrue(packed.success, packed.output)
      assert.include(packed.stdout, 'Team pack')
      const packedJson = yield* run(dirs, ['plugins', 'catalog', '--json'])
      assert.include(packedJson.stdout, '"packs": [')
      assert.include(packedJson.stdout, '"id": "team-pack"')
      assert.include(packedJson.stdout, '"path": "plugins/mono"')
      yield* run(dirs, ['plugins', 'catalog', 'remove-source', 'v2'])

      const line = (command: string, result: CliResult) => [`$ ${command}`, ...(result.output.trimEnd() === '' ? [] : [result.output.trimEnd()])].join('\n')
      yield* recordOutput({
        directory: 'apps/cli/artifacts',
        name: 'plugins-catalog-sources',
        command: 'notre plugins catalog sources (one session: preview an address, add a source that is down, list, refresh one, remove it, list)',
        text: [
          line('notre plugins catalog check-source <host>/next/notrecode.catalog.json', preview),
          line('notre plugins catalog add-source <host>/down/notrecode.catalog.json --name mirror', added),
          line('notre plugins catalog sources', listed),
          line('notre plugins catalog sources team --refresh', refreshed),
          line('notre plugins catalog remove-source mirror', removed),
          line('notre plugins catalog sources', after),
          line('notre plugins catalog', packed),
        ].join('\n\n'),
        replace: [
          [dirs.home, '<home>'],
          [dirs.project, '<project>'],
          [host, '<host>'],
        ],
      })
    }),
  )
})
