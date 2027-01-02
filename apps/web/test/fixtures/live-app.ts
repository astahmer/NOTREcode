import * as NodeServices from '@effect/platform-node/NodeServices'
import { Account } from '@notrecode/models'
import { bootScope } from '@notrecode/runtime/boot-scope'
import { openLive, type LiveOptions } from '@notrecode/web-testing/live'
import { ConfigProvider, Context, Effect, Layer, Logger, Schema } from 'effect'
import { startDevRuntime } from '../../src/server/dev-runtime.ts'

const Accounts = Schema.fromJsonString(Schema.Array(Account))

/** The dev entry's flags (`dev.ts`), as a browser test passes them in `devArgs`. */
const flagsOf = (args: ReadonlyArray<string>) => {
  const known = ['--project', '--token', '--review-mode', '--models-accounts', '--default-model', '--profile', '--safe', '--keep-config']
  const unknown = args.find(arg => arg.startsWith('--') && !known.includes(arg))
  if (unknown !== undefined) throw new Error(`a live session does not read ${unknown}; it knows ${known.join(', ')}.`)
  const value = (name: string) => {
    const at = args.indexOf(name)
    return at === -1 ? undefined : args[at + 1]
  }

  return { value, has: (name: string) => args.includes(name) }
}

/**
 * The dev server and the page it serves, both in the test's process: the server `dev.ts` boots, without Vite, and what
 * `entry.ts` mounts once it is connected.
 */
export const openLiveSession = openLive({
  server: ({ home, args }) => {
    // The server runs in this worker, so its host reads the worker's own variables: name the machine as every test's child
    // process does (`Host.hostname`), or a page that shows it carries the real name and its picture is refused.
    globalThis.process.env['NOTRECODE_TEST_MACHINE_NAME'] ??= 'my-machine'
    // The page draws whatever each plugin puts on it. One left out would only be missing from the picture, and no call would
    // say so: a live page boots every plugin, now and when its settings change. Vitest's setup narrows the next file again.
    bootScope.choose = undefined
    const flags = flagsOf(args)
    const accounts = flags.value('--models-accounts')
    return Effect.gen(function* () {
      const started = yield* startDevRuntime({
        home,
        serverPort: 0,
        project: flags.value('--project'),
        token: flags.value('--token'),
        reviewMode: flags.value('--review-mode'),
        modelsAccounts: accounts === undefined ? undefined : yield* Schema.decodeUnknownEffect(Accounts)(accounts),
        defaultModel: flags.value('--default-model'),
        profile: flags.value('--profile'),
        safe: flags.has('--safe'),
        keepConfig: flags.has('--keep-config'),
      })

      return { wsUrl: started.wsUrl, token: started.token, second: started.second }
    }).pipe(Effect.provide(Layer.merge(ConfigProvider.layer(ConfigProvider.fromEnvRecord({ ...globalThis.process.env })), Logger.layer([]))))
  },
  mount: async options => (await import('./live-mount.ts')).mountPage(options),
})

type Session = Effect.Success<ReturnType<typeof openLiveSession>>

/** The file's one live session, shared by every test of an `it.layer(LiveSessionLayer(…))` block, as `DevSession` is. */
export class LiveSession extends Context.Service<LiveSession, Session>()('web/LiveSession') {}

export const LiveSessionLayer = (options: LiveOptions & { readonly script: string }) =>
  Layer.effect(LiveSession, openLiveSession(options.script, options)).pipe(Layer.provideMerge(NodeServices.layer))
