import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { type CliResult, runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch } from '@notrecode/cli-testing/scratch'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * Share links on the CLI channel: the generated `share-links` commands of `plugins/share-links`, recorded under
 * `apps/cli/artifacts/` with `NOTRECODE_SCREENSHOTS=1`. A real token never reaches a recording: the `/share/<token>` lines
 * are replaced with `/share/<token>` before they are written.
 */
describe('notre share-links: read-only public links', () => {
  it.live(
    'enable the plugin, create a link for a thread, list it, revoke it',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        /** A share token is real: recordings and failure messages never keep one. */
        const withoutToken = (text: string) => text.replaceAll(/msl_[A-Za-z0-9_-]{40,}/gu, 'msl_<token>')
        /** Ids and paths change every run: each is masked the moment it is known, in the command line and in the output. */
        const replacements: Array<readonly [string, string]> = []
        const mask = (from: string, to: string) => {
          if (from !== '') replacements.push([from, to])
        }
        const masked = (text: string) => replacements.reduce((current, [from, to]) => current.replaceAll(from, to), text.replaceAll(dirs.root, '<tmp>'))
        const record = (name: string, args: ReadonlyArray<string>, result: CliResult) =>
          recordOutput({
            directory: 'apps/cli/artifacts',
            name,
            command: masked(`notre ${args.map(arg => (arg.includes(' ') || arg.startsWith('[') ? `'${arg}'` : arg)).join(' ')}`),
            text: masked(
              withoutToken(
                `${result.output}${result.failure === undefined ? '' : `error: ${result.failure.message}\nhint: ${result.failure.hint}\n[exit ${result.exitCode}]\n`}`,
              ).replace(/\b1[6-9]\d{11}\b/gu, '<ms>'),
            ),
            replace: [],
          })
        const step = (name: string, args: ReadonlyArray<string>, beforeRecord: (result: CliResult) => void = () => {}) =>
          Effect.gen(function* () {
            const result = yield* notre(...args)
            assert.isTrue(result.success, `${args.join(' ')}\n${withoutToken(result.output)}${withoutToken(result.failure?.message ?? '')}`)
            beforeRecord(result)
            yield* record(name, args, result)

            return result
          })

        yield* step('share-links-enable', ['plugins', 'enable', 'share-links'])
        const threadIdOf = (result: CliResult) => result.stdout.trim().split('\n')[0] ?? ''
        const thread = yield* step('share-links-thread', ['threads', 'new', 'Fix the login redirect'], result => mask(threadIdOf(result), '<thread>'))
        const threadId = threadIdOf(thread)
        yield* step('share-links-message', ['threads', 'send', threadId, 'The redirect loops because the cookie path is wrong.'], result =>
          mask(/^1\t(\S+)$/mu.exec(result.stdout)?.[1] ?? '', '<message>'),
        )

        const created = yield* step('share-links-create', ['share-links', 'create', threadId])
        assert.include(created.output, '/share/msl_')
        assert.include(created.output, 'shown once')
        const token = created.output.match(/msl_[A-Za-z0-9_-]{40,}/u)?.[0] ?? ''
        assert.isTrue(token !== '', 'the created link carries its one-time token')

        const listed = yield* step('share-links-list', ['share-links', 'list'], result =>
          mask(/^([A-Za-z0-9_-]{16,})\s/mu.exec(result.output)?.[1] ?? '', '<share>'),
        )
        assert.notInclude(listed.output, token, 'listing never returns the token')
        const id = listed.output.match(/^([A-Za-z0-9_-]{16,})\s/mu)?.[1] ?? ''
        assert.isTrue(id !== '', 'the list shows the share id the revoke takes')

        yield* step('share-links-revoke', ['share-links', 'revoke', id, '--yes'])
        const after = yield* step('share-links-list-after', ['share-links', 'list'])
        assert.notInclude(after.output, id, 'a revoked link is not listed as active')
        assert.include(after.output, 'no share link')
        const revoked = yield* step('share-links-list-revoked', ['share-links', 'list', '--all'])
        assert.include(revoked.output, id, '--all lists the revoked link')
        assert.notInclude(revoked.output, token)

        // The generated page is not the CLI's job; the recording only proves the commands exist and never print a token.
        assert.notInclude(yield* fs.readFileString(path.join(dirs.home, 'config.json')).pipe(Effect.orElseSucceed(() => '')), token)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Eight commands, each booting the CLI runtime in-process with the share plugin's migrations.
    60_000,
  )

  it.live(
    'a link created with a passphrase and an expiry is listed as protected, and neither the passphrase nor a token is printed',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const passphrase = 'correct horse battery staple'
        const withoutToken = (text: string) => text.replaceAll(/msl_[A-Za-z0-9_-]{40,}/gu, 'msl_<token>')
        const transcript: Array<string> = []
        const step = (args: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            const result: CliResult = yield* notre(...args)

            assert.isTrue(result.success, `${args.join(' ')}\n${withoutToken(result.output)}${result.failure?.message ?? ''}`)
            transcript.push(
              `$ notre ${args
                .map(arg => (arg.includes(' ') ? `'${arg}'` : arg))
                .join(' ')
                .replaceAll(passphrase, '<passphrase>')}\n${withoutToken(result.output).trimEnd()}`,
            )
            return result
          })

        yield* step(['plugins', 'enable', 'share-links'])
        const thread = yield* step(['threads', 'new', 'Fix the login redirect'])
        const threadId = thread.stdout.trim().split('\n')[0] ?? ''
        yield* step(['threads', 'send', threadId, 'The redirect loops because the cookie path is wrong.'])

        const protectedLink = yield* step(['share-links', 'create', threadId, '--passphrase', passphrase, '--expires-in-hours', '24'])
        assert.include(protectedLink.output, '/share/msl_')
        assert.notInclude(protectedLink.output, passphrase, 'the passphrase is never echoed')
        const expiring = yield* step(['share-links', 'create', threadId, '--mode', 'snapshot', '--expires-in-hours', '1'])
        assert.notInclude(expiring.output, passphrase)

        const listed = yield* step(['share-links', 'list', '--json'])
        // SAFETY: `share-links list --json` prints the operation's own encoded array, and any field this record needs is asserted below.
        const links = JSON.parse(listed.stdout) as ReadonlyArray<{ id: string; mode: string; protected: boolean; expiresAt: number | null }>
        assert.lengthOf(links, 2)
        const live = links.find(link => link.mode === 'live')
        const snapshot = links.find(link => link.mode === 'snapshot')
        assert.isTrue(live?.protected, 'the passphrase link is the protected one')
        assert.strictEqual(snapshot?.protected, false)
        const day = 24 * 60 * 60 * 1000
        assert.isAtLeast((live?.expiresAt ?? 0) - WallClock.currentTimeMillis(), day - 60_000, 'the 24-hour expiry is in a day')
        assert.isBelow((snapshot?.expiresAt ?? 0) - WallClock.currentTimeMillis(), day, 'the snapshot expiry is the hour it was given')
        assert.notInclude(listed.stdout, passphrase)
        assert.notInclude(listed.stdout, 'msl_', 'listing never returns a token')

        // Ids and epochs become placeholders, so two runs of the recording diff cleanly; a token never appears at all.
        const ids = [...new Set([...transcript.join('\n').matchAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu)].map(match => match[0]))]
        // A share id is random per run and printed only in this list, so it is a placeholder too.
        const shares = links.map((link, index): readonly [string, string] => [link.id, `<share${index + 1}>`])
        const text = transcript.join('\n\n').replace(/\b1[6-9]\d{11}\b/gu, '<ms>')
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'share-links-protect',
          command: 'notre share-links create --passphrase --expires-in-hours, then list --json (one session)',
          text,
          replace: [[dirs.root, '<tmp>'], ...ids.map((id, index): readonly [string, string] => [id, `<id${index + 1}>`]), ...shares],
        })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Six commands, each booting the CLI runtime in-process with the share plugin's migrations.
    60_000,
  )

  // Multiplayer M67 (VISION §6 item 32): `neverExpires` was read as the command's confirm opt-in, so `--yes` (and a
  // terminal's "yes") made every page never expire and refused `--expires-in-hours` as both. A terminal and `--yes` take
  // the same path, so `--yes` stands for both here.
  it.live(
    'create takes the default days, --expires-in-hours, or --never-expires, and refuses the last two together',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const withoutToken = (text: string) => text.replaceAll(/msl_[A-Za-z0-9_-]{40,}/gu, 'msl_<token>')
        const ok = (args: ReadonlyArray<string>) =>
          Effect.tap(notre(...args), result =>
            Effect.sync(() => assert.isTrue(result.success, `${args.join(' ')}\n${withoutToken(result.output)}${result.failure?.message ?? ''}`)),
          )
        yield* ok(['plugins', 'enable', 'share-links'])
        const threadId = (yield* ok(['threads', 'new', 'Fix the login redirect'])).stdout.trim().split('\n')[0] ?? ''
        yield* ok(['threads', 'send', threadId, 'The redirect loops because the cookie path is wrong.'])

        /** The expiry of the one link `create` just made: the newest in the list. */
        const expiryOfLast = Effect.gen(function* () {
          const listed = yield* ok(['share-links', 'list', '--json'])

          // SAFETY: `share-links list --json` prints the operation's own encoded array; only these two fields are read.
          const links = JSON.parse(listed.stdout) as ReadonlyArray<{ createdAt: number; expiresAt: number | null }>
          return links.toSorted((a, b) => b.createdAt - a.createdAt)[0]?.expiresAt
        })
        const fromNow = (at: number | null | undefined) => (at === null || at === undefined ? at : at - WallClock.currentTimeMillis())
        const hour = 60 * 60 * 1000

        yield* ok(['share-links', 'create', threadId, '--yes'])
        const plain = fromNow(yield* expiryOfLast)
        assert.isNumber(plain, 'a page made with no expiry flag expires, as the Share sheet’s default does')
        assert.closeTo(plain ?? 0, 7 * 24 * hour, 60_000, 'the default is Public page expiry, 7 days')

        yield* ok(['share-links', 'create', threadId, '--expires-in-hours', '24', '--yes'])
        assert.closeTo(fromNow(yield* expiryOfLast) ?? 0, 24 * hour, 60_000, '--expires-in-hours 24 is a day')

        yield* ok(['share-links', 'create', threadId, '--never-expires'])
        assert.isNull(yield* expiryOfLast, '--never-expires is never, for the installation owner')

        const both = yield* notre('share-links', 'create', threadId, '--never-expires', '--expires-in-hours', '24')
        assert.isFalse(both.success)
        assert.include(both.failure?.message ?? '', 'cannot both expire and never expire')
        assert.include(both.failure?.hint ?? '', '--expires-in-hours')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )
})
