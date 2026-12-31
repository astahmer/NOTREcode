import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Option, Schema } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { runMainIn, startCli } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'

const Created = Schema.Struct({
  requestId: Schema.String,
  matchCode: Schema.String,
  host: Schema.String,
  expiresAt: Schema.Int,
  approveCommand: Schema.String,
  otherHome: Schema.Boolean,
})
const InboxPage = Schema.fromJsonString(
  Schema.Struct({
    items: Schema.Array(Schema.Struct({ id: Schema.String, notification: Schema.NullOr(Schema.Struct({ eventId: Schema.String })) })),
  }),
)
const Approved = Schema.Struct({ _tag: Schema.Literal('Approved'), token: Schema.String, participant: Schema.Struct({ id: Schema.String }) })

/** What the served page sends: a same-origin JSON POST. No page is rendered: the access request is two HTTP calls. */
const post = (url: string, route: string, body: Schema.Json) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    const response = yield* client.execute(
      HttpClientRequest.post(`${url}${route}`).pipe(HttpClientRequest.setHeader('origin', url), HttpClientRequest.bodyJsonUnsafe(body)),
    )

    return { status: response.status, body: yield* response.text }
  }).pipe(Effect.orDie)

/** Reads the server's stdout until a line holds `text`: it prints its address, its ws URL and the web UI link first. */
const lineWith = (stream: { readonly nextLine: Effect.Effect<string> }, text: string) =>
  Effect.gen(function* () {
    for (;;) {
      const line = yield* stream.nextLine
      if (line.includes(text)) return line
    }
  }).pipe(
    Effect.timeoutOption('20 seconds'),
    Effect.flatMap(Option.match({ onNone: () => Effect.die(`notre serve printed no line holding ${text} within 20 s`), onSome: Effect.succeed })),
  )

/**
 * `notre serve` and each command are their own CLI boot in this process, on one home: what they share is the home's
 * store, as two processes would. Commands go through `runMainIn`, so stderr holds the rendered error the binary prints. `web-requests.system.test.ts` keeps the one claim that needs two real processes.
 */
describe('notre web requests', () => {
  it.live(
    'lists the request a browser made, hints at the paired server when empty, approves by match code and denies from the inbox',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const elsewhere = yield* scratch
        const notre = (at: { readonly home: string; readonly project: string }, args: ReadonlyArray<string>) =>
          runMainIn({ home: at.home, project: at.project, args })

        const server = yield* startCli({ home: dirs.home, project: dirs.project, args: ['serve', '--no-hot', '--port', '0'], terminal: false })
        const served = (yield* lineWith(server, 'http://')).replace(/^http\s+/u, '')

        // Nothing pending yet: the answer names the home it read and the server that records requests there.
        const empty = yield* notre(dirs, ['web', 'requests'])
        assert.strictEqual(empty.exitCode, 0, empty.stderr)
        assert.include(empty.stdout, 'nobody is waiting to sign in.')
        assert.include(empty.stderr, dirs.home)
        assert.include(empty.stderr, served, 'an empty list names the running server it looked at')
        // Another installation has no server: it says so and names the command for the right one.
        const wrongHome = yield* notre(elsewhere, ['web', 'requests'])
        assert.strictEqual(wrongHome.exitCode, 0, wrongHome.stderr)
        assert.include(wrongHome.stderr, elsewhere.home)
        assert.include(wrongHome.stderr, 'no `notre serve` is running')
        assert.include(wrongHome.stderr, 'NOTRECODE_HOME=')

        // An installation that paired a server knows it by name: its own shell runs no `notre serve`, so the empty list
        // names the flag that reads the paired one instead of leaving the reader to guess (QA remote #5).
        const link = yield* notre(dirs, ['web', 'sign-in'])
        assert.strictEqual(link.exitCode, 0, link.stderr)
        const minted = /https?:\/\/\S+/u.exec(link.stdout)?.[0] ?? ''
        assert.notStrictEqual(minted, '', `notre web sign-in prints the link to paste: ${link.stdout}`)
        const paired = yield* notre(elsewhere, ['servers', 'add', 'scratch', minted])
        assert.strictEqual(paired.exitCode, 0, paired.stderr)

        const pairedHint = yield* notre(elsewhere, ['web', 'requests'])
        assert.strictEqual(pairedHint.exitCode, 0, pairedHint.stderr)
        assert.include(pairedHint.stderr, '`notre web requests --server scratch`', 'the empty list names the paired server')
        assert.include(pairedHint.stderr, 'names: scratch', 'and the names the pairing holds')
        assert.include(pairedHint.stderr, '`notre servers list`', 'with the command that lists every pairing')

        const asked = yield* post(served, '/web/request', { name: 'Laptop' })
        assert.strictEqual(asked.status, 200, asked.body)
        const request = Schema.decodeUnknownSync(Schema.fromJsonString(Created))(asked.body)

        // The server's own log carries one line with the match code and the command that approves it.
        const line = yield* lineWith(server, request.matchCode)
        assert.include(line, 'access request from Laptop')
        assert.include(line, `NOTRECODE_HOME=${dirs.home} notre approve ${request.matchCode}`)
        assert.strictEqual(request.approveCommand, `notre approve ${request.matchCode}`, 'the page shows the bare command')
        assert.isTrue(request.otherHome, 'and says the home differs')
        assert.notInclude(asked.body, dirs.home, 'the unauthenticated page never learns the home path')
        assert.notInclude(line, request.requestId, 'the browser’s request id never reaches the log')

        const listed = yield* notre(dirs, ['web', 'requests'])
        assert.strictEqual(listed.exitCode, 0, listed.stderr)
        assert.include(listed.stdout, request.matchCode)
        assert.include(listed.stdout, 'Laptop')

        // The same request, read from the installation that paired the server: `--server` reaches the server's own list,
        // which is the whole point of the hint an empty local list prints.
        const fromPaired = yield* notre(elsewhere, ['web', 'requests', '--server', 'scratch'])
        assert.strictEqual(fromPaired.exitCode, 0, fromPaired.stderr)
        assert.include(fromPaired.stdout, request.matchCode)
        assert.include(fromPaired.stdout, 'Laptop')

        const approvedRun = yield* notre(dirs, ['approve', request.matchCode])
        assert.strictEqual(approvedRun.exitCode, 0, approvedRun.stderr)
        assert.include(approvedRun.stdout, 'approved')

        const status = yield* post(served, '/web/request/status', { requestId: request.requestId })
        assert.strictEqual(status.status, 200)
        const session = Schema.decodeUnknownSync(Schema.fromJsonString(Approved))(status.body)
        assert.match(session.token, /^mws_/u)
        assert.strictEqual(session.participant.id, 'local', 'the browser acts as the owner who approved')

        // The long spelling stays an alias of the same command: it reaches the same request, already approved.
        const again = yield* notre(dirs, ['web', 'requests', 'approve', request.matchCode])
        assert.notStrictEqual(again.exitCode, 0, 'one approval yields one session')
        assert.include(again.stderr, 'already signed a browser in')

        const second = yield* post(served, '/web/request', { name: 'Studio' })
        assert.strictEqual(second.status, 200)
        const secondRequest = Schema.decodeUnknownSync(Schema.fromJsonString(Created))(second.body)
        const inbox = yield* notre(dirs, ['inbox', '--json'])
        assert.strictEqual(inbox.exitCode, 0, inbox.stderr)
        const row = Schema.decodeUnknownSync(InboxPage)(inbox.stdout).items[0]
        if (row === undefined || row.notification === null) return yield* Effect.die('the new access request is not in the inbox')
        const deny = ['inbox', 'act', row.id, 'deny', '--event-id', row.notification.eventId]
        const denied = yield* notre(dirs, deny)
        assert.strictEqual(denied.exitCode, 0, denied.stderr)
        assert.include(denied.stdout, 'Action applied.')
        const stale = yield* notre(dirs, deny)
        assert.notStrictEqual(stale.exitCode, 0)
        assert.include(stale.stderr, 'no longer actionable')
        const deniedStatus = yield* post(served, '/web/request/status', { requestId: secondRequest.requestId })
        assert.strictEqual(deniedStatus.status, 200)
        assert.deepStrictEqual(JSON.parse(deniedStatus.body), { _tag: 'Denied' })
        yield* server.stop
      }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, FetchHttpClient.layer]), Effect.orDie),
    // One in-process server and twelve one-shot CLI boots on its home (SQLite shared with the server).
    60_000,
  )
})
