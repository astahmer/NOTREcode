import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, it } from '@effect/vitest'
import { runCliIn, startCli } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'
import { Effect, Path, Schedule } from 'effect'
import { FetchHttpClient, HttpClient } from 'effect/http'
import { hostedServer } from './fixtures/hosted-oauth.ts'

it.live(
  'notre mcp sign-in prints the provider URL and completes sign-in through its loopback listener',
  () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const path = yield* Path.Path
      const hosted = yield* hostedServer({ redirect: true })
      const installation = { home: dirs.home, project: dirs.project }
      yield* dirs.writeFile(
        path.join(dirs.home, 'config.json'),
        JSON.stringify({ plugins: { builtin: { 'secret-stores': { config: { order: ['file'], writeTo: 'file' } } } } }),
      )
      const added = yield* runCliIn({ ...installation, args: ['mcp', 'add', 'remote', '--url', hosted.url] })
      assert.isTrue(added.success, added.output)

      // The command waits for the callback. Read its status output while the listener is still bound.
      const cli = yield* startCli({ ...installation, args: ['mcp', 'sign-in', 'remote'] })
      const prompt = 'Open this URL in a browser to sign in to remote:'
      const printed = yield* cli.stderr.pipe(
        Effect.map(text => {
          const lines = text.split('\n')
          const index = lines.indexOf(prompt)
          return index < 0 ? '' : (lines[index + 1] ?? '')
        }),
        Effect.repeat({ until: line => line !== '', schedule: Schedule.spaced('20 millis') }),
        Effect.timeout('15 seconds'),
      )
      const authorization = new URL(printed)
      assert.strictEqual(authorization.origin, new URL(hosted.url).origin)
      assert.strictEqual(authorization.pathname, '/authorize')
      assert.strictEqual(authorization.searchParams.get('resource'), hosted.url)
      assert.isNotEmpty(authorization.searchParams.get('state') ?? '')
      const redirect = new URL(authorization.searchParams.get('redirect_uri') ?? '')
      assert.strictEqual(redirect.protocol, 'http:')
      assert.strictEqual(redirect.hostname, '127.0.0.1')
      assert.isAbove(Number(redirect.port), 0)
      assert.strictEqual(redirect.pathname, '/callback')

      // Follow the synthetic provider's 302 exactly as printed. Only the CLI can complete the exchange.
      const client = yield* HttpClient.HttpClient
      const response = yield* client.get(printed)
      assert.strictEqual(response.status, 200)
      assert.include(yield* response.text, 'Signed in to remote. You can close this tab.')
      yield* cli.done
      const result = yield* cli.nextLine.pipe(Effect.timeout('2 seconds'))
      assert.match(result, /^✓ signed in to remote: connected, [1-9]\d* tools; sign out: notre mcp sign-out remote$/u)
      const output = `${yield* cli.stderr}\n${result}`
      for (const value of ['code-1', 'access-1', 'refresh-1']) assert.notInclude(output, value)
    }).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer), Effect.provide(NodeServices.layer)),
  // Two CLI boots, provider discovery, the loopback redirect and a fresh MCP connection.
  30_000,
)
