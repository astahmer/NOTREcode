import { assert, describe, it } from '@effect/vitest'
import { chatBridgeEvents, chatBridgeRelay, chatBridgeStatus } from '@notrecode/chat-bridge/contracts'
import type { ChatBridgeConfig } from '@notrecode/chat-bridge/config'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { secretsSet } from '@notrecode/runtime-contracts/secret-backends'
import { Effect, Layer, Redacted } from 'effect'
import { local, type ProfileOptions, type Runtime } from '../src/index.ts'
import { environment, platform, scratch } from './harness.ts'

/** One process lifetime on `home` with nothing in its environment: the token can only come from a secret store. */
const session = <A, E>(options: { readonly home: string; readonly profile: ProfileOptions; readonly use: Effect.Effect<A, E, Kernel | Runtime> }) =>
  options.use.pipe(Effect.provide(local(options.profile).pipe(Layer.provide(environment({ NOTRECODE_HOME: options.home })))))

/**
 * `notre secrets set DISCORD_BOT_TOKEN` stores the token in a secret store, which a plugin can read only through the
 * kernel. The chat bridge resolved it while its own generation was being set up, before any kernel answered, so a cold
 * `notre serve` reported the stored token as not set and never listened, while a hot reload of the same config worked.
 */
describe('the chat bridge built-in', () => {
  it.live('reads a bot token kept in a secret store on a cold boot', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* dirs.writeJson(dirs.installationFile, {
        plugins: {
          builtin: {
            'secret-stores': { config: { writeTo: 'file' } },
            // A closed local port: nothing here may reach Discord.
            'chat-bridge': {
              enabled: true,
              config: { discordGuild: '123456789012345678', discordChannel: '1578827168488628244', discordApi: 'http://127.0.0.1:9' },
            },
          },
        },
      })
      const profile: ProfileOptions = { project: dirs.project, pluginLoad: 'off' }
      yield* session({
        home: dirs.home,
        profile,
        use: Effect.flatMap(Kernel, kernel => kernel.invoke(secretsSet, { value: Redacted.make('bot-token-not-real'), alias: 'DISCORD_BOT_TOKEN' })),
      })
      const status = yield* session({ home: dirs.home, profile, use: Effect.flatMap(Kernel, kernel => kernel.invoke(chatBridgeStatus, {})) })
      assert.strictEqual(status.connection.problem, null, `the stored token was not read: ${status.connection.problem}`)
      assert.strictEqual(status.connection.platform, 'discord')
    }).pipe(Effect.provide(platform)),
  )
})

/**
 * Multiplayer M57: on Slack the listener `notre serve` starts is the one that hands deliveries to the bridge. With the
 * secrets missing at boot it starts as the unconfigured adapter's, which listens to nothing, so a delivery signed once
 * the secrets are stored is acknowledged and never read: the repair has to say to restart, as Discord's does.
 */
describe('the chat bridge built-in on Slack', () => {
  it('describes itself for either platform, since Settings and the reference show it on a Slack install too', async () => {
    // Loaded here, after the runtime: the built-in module is part of the runtime's own import cycle.
    const { chatBridgeBuiltin } = await import('../src/chat-bridge-builtin.ts')
    const description = chatBridgeBuiltin().description
    assert.notInclude(description, 'into a Discord thread')
    assert.include(description, 'Discord or Slack')
  })

  it.live('says to restart notre serve after storing the Slack secrets', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* dirs.writeJson(dirs.installationFile, {
        plugins: {
          builtin: {
            'secret-stores': { config: { writeTo: 'file' } },
            // A closed local port: nothing here may reach Slack.
            'chat-bridge': { enabled: true, config: { platform: 'slack', slackChannel: 'C0NOTRE', slackApi: 'http://127.0.0.1:9' } },
          },
        },
      })
      const profile: ProfileOptions = { project: dirs.project, pluginLoad: 'off' }
      const status = yield* session({ home: dirs.home, profile, use: Effect.flatMap(Kernel, kernel => kernel.invoke(chatBridgeStatus, {})) })
      assert.strictEqual(status.connection.state, 'unconfigured')
      assert.include(status.connection.problem ?? '', 'SLACK_BOT_TOKEN')
      assert.include(status.connection.hint ?? '', 'restart `notre serve`')
    }).pipe(Effect.provide(platform)),
  )
})

/**
 * Multiplayer M59 (D145 PROPOSED): `chat-bridge.platforms` lists Discord and Slack, so one installation bridges both.
 * Each platform's connection is its own: one that is set up works while the other says what it lacks, under its name.
 */
describe('the chat bridge built-in on Discord and Slack together', () => {
  it.live('reports both connections, each with its own repair', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* dirs.writeJson(dirs.installationFile, {
        plugins: {
          builtin: {
            'secret-stores': { config: { writeTo: 'file' } },
            // Closed local ports: nothing here may reach Discord or Slack.
            'chat-bridge': {
              enabled: true,
              config: {
                platforms: ['discord', 'slack'],
                discordGuild: '123456789012345678',
                discordChannel: '1578827168488628244',
                discordApi: 'http://127.0.0.1:9',
                slackChannel: 'C0NOTRE',
                slackApi: 'http://127.0.0.1:9',
              },
            },
          },
        },
      })
      const profile: ProfileOptions = { project: dirs.project, pluginLoad: 'off' }
      yield* session({
        home: dirs.home,
        profile,
        use: Effect.flatMap(Kernel, kernel => kernel.invoke(secretsSet, { value: Redacted.make('bot-token-not-real'), alias: 'DISCORD_BOT_TOKEN' })),
      })
      const status = yield* session({ home: dirs.home, profile, use: Effect.flatMap(Kernel, kernel => kernel.invoke(chatBridgeStatus, {})) })
      assert.strictEqual(status.connection.platform, 'discord', 'the first one listed is the default')
      const [discord, slack] = status.connections ?? []
      assert.deepStrictEqual([discord?.platform, discord?.problem], ['discord', null])
      assert.deepStrictEqual([slack?.platform, slack?.state], ['slack', 'unconfigured'])
      assert.include(slack?.problem ?? '', 'SLACK_BOT_TOKEN')
      // The route is served for Slack; a delivery named Discord is told Discord pushes nothing there.
      const discordDelivery = yield* session({
        home: dirs.home,
        profile,
        use: Effect.flatMap(Kernel, kernel => kernel.invoke(chatBridgeEvents, { platform: 'discord', headers: {}, body: '{}' })),
      })
      assert.deepStrictEqual([discordDelivery.status, discordDelivery.body], [404, 'Discord is not delivered over HTTP to this server'])
    }).pipe(Effect.provide(platform)),
  )

  it.live('names the platform whose place is not set', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* dirs.writeJson(dirs.installationFile, {
        plugins: {
          builtin: { 'chat-bridge': { enabled: true, config: { platforms: ['slack', 'discord'], slackChannel: 'C0NOTRE', slackApi: 'http://127.0.0.1:9' } } },
        },
      })
      const profile: ProfileOptions = { project: dirs.project, pluginLoad: 'off' }
      const status = yield* session({ home: dirs.home, profile, use: Effect.flatMap(Kernel, kernel => kernel.invoke(chatBridgeStatus, {})) })
      assert.deepStrictEqual(
        status.connections?.map(each => [each.platform, each.problem]),
        [
          ['slack', 'secret:SLACK_BOT_TOKEN is not set'],
          ['discord', 'no Discord server and channel are set'],
        ],
      )
    }).pipe(Effect.provide(platform)),
  )
})

/**
 * Multiplayer M66 (D159 PROPOSED): a relay address over plain http to another machine would carry the relay token in
 * clear, so the bridge refuses it. An installation that configured one before M66 (M60's own example was `http://<that
 * server>/chat-bridge/relay`) must still boot: refusing it in the config's schema failed every `notre` command and
 * `notre serve` itself with `config_invalid`. The bridge loads, listens to nothing, and its status names https.
 */
describe('the chat bridge built-in with a plain http relay', () => {
  for (const platform_ of ['discord', 'slack'] as const)
    it.live(`boots, and the ${platform_} bridge refuses the address naming https`, () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const where =
          platform_ === 'discord'
            ? { discordGuild: '123456789012345678', discordChannel: '1578827168488628244', discordApi: 'http://127.0.0.1:9' }
            : { platform: 'slack', slackChannel: 'C0NOTRE', slackApi: 'http://127.0.0.1:9' }
        yield* dirs.writeJson(dirs.installationFile, {
          plugins: {
            builtin: {
              'secret-stores': { config: { writeTo: 'file' } },
              'chat-bridge': {
                enabled: true,
                config: { ...where, transport: 'relay', routing: 'routed', relayUrl: 'http://hub.example.com:7340/chat-bridge/relay' },
              },
            },
          },
        })
        const profile: ProfileOptions = { project: dirs.project, pluginLoad: 'off' }
        yield* session({
          home: dirs.home,
          profile,
          use: Effect.flatMap(Kernel, kernel =>
            Effect.all([
              kernel.invoke(secretsSet, { value: Redacted.make('bot-token-not-real'), alias: 'DISCORD_BOT_TOKEN' }),
              kernel.invoke(secretsSet, { value: Redacted.make('bot-token-not-real'), alias: 'SLACK_BOT_TOKEN' }),
              kernel.invoke(secretsSet, { value: Redacted.make('signing-not-real'), alias: 'SLACK_SIGNING_SECRET' }),
              kernel.invoke(secretsSet, { value: Redacted.make('relay-not-real'), alias: 'CHAT_BRIDGE_RELAY_TOKEN' }),
            ]),
          ),
        })
        const status = yield* session({ home: dirs.home, profile, use: Effect.flatMap(Kernel, kernel => kernel.invoke(chatBridgeStatus, {})) })
        assert.strictEqual(status.connection.state, 'unconfigured')
        assert.include(status.connection.problem ?? '', 'plain http')
        assert.include(status.connection.hint ?? '', 'https://')
      }).pipe(Effect.provide(platform)),
    )
})

/**
 * Multiplayer M70 (D166 PROPOSED): an installation bridging Discord and Slack with `routing: routed` builds one hub for
 * both, whose relay route speaks for both platforms; a Discord-only one (the owner's live install) builds Discord's
 * own, which answers as before. Nothing listens in a plain session, so each hub answers the not-listening 503 in the
 * words of what it hears.
 */
describe('the chat bridge built-in routing Discord and Slack on one hub', () => {
  const discordPlace = { discordGuild: '123456789012345678', discordChannel: '1578827168488628244', discordApi: 'http://127.0.0.1:9' }
  const relayStatus = (config: Partial<ChatBridgeConfig>) =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* dirs.writeJson(dirs.installationFile, {
        plugins: { builtin: { 'secret-stores': { config: { writeTo: 'file' } }, 'chat-bridge': { enabled: true, config } } },
      })
      const profile: ProfileOptions = { project: dirs.project, pluginLoad: 'off' }
      return yield* session({
        home: dirs.home,
        profile,
        use: Effect.flatMap(Kernel, kernel =>
          Effect.andThen(
            Effect.all([
              kernel.invoke(secretsSet, { value: Redacted.make('bot-token-not-real'), alias: 'DISCORD_BOT_TOKEN' }),
              kernel.invoke(secretsSet, { value: Redacted.make('bot-token-not-real'), alias: 'SLACK_BOT_TOKEN' }),
              kernel.invoke(secretsSet, { value: Redacted.make('signing-not-real'), alias: 'SLACK_SIGNING_SECRET' }),
              kernel.invoke(secretsSet, { value: Redacted.make('relay-not-real'), alias: 'CHAT_BRIDGE_RELAY_TOKEN' }),
            ]),
            kernel.invoke(chatBridgeRelay, { method: 'GET', path: '/relay/status', query: {}, authorization: 'Bearer relay-not-real', body: '' }),
          ),
        ),
      })
    }).pipe(Effect.provide(platform))

  it.live('builds one hub for both platforms', () =>
    Effect.gen(function* () {
      const answer = yield* relayStatus({
        ...discordPlace,
        platforms: ['discord', 'slack'],
        slackChannel: 'C0NOTRE',
        slackApi: 'http://127.0.0.1:9',
        routing: 'routed',
      })
      assert.strictEqual(answer.status, 503)
      assert.include(answer.body, 'not listening for Discord or Slack')
    }),
  )

  it.live('keeps a Discord-only installation on Discord’s own hub, as before', () =>
    Effect.gen(function* () {
      const answer = yield* relayStatus({ ...discordPlace, routing: 'routed' })
      assert.strictEqual(answer.status, 503)
      assert.include(answer.body, 'does not hold the bot’s Discord Gateway')
      assert.notInclude(answer.body, 'Slack')
    }),
  )
})
