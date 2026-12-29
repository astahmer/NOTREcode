import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { callerIsPerson, callerRootedAtOwner, CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { CurrentRunScope } from '@notrecode/runs/scope'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { threadsArchive, threadsPurge } from '@notrecode/threads/contracts'
import { Effect, Schema } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { attentionContributions } from './attention.ts'
import { makeBrowse } from './browse.ts'
import { ChromeRefused, BrowserUse } from './contracts.ts'
import { chromeExposures } from './exposures.ts'
import { makeSessions } from './sessions.ts'
import { makeStops } from './stops.ts'
import { browserUseUi } from './ui-metadata.ts'

/** The owner in person: no agent, automation, plan step or MCP client, and no guest of a shared thread. */
const ownerInPerson = Effect.map(Effect.all([callerIsPerson, callerRootedAtOwner]), ([person, owner]) => person && owner)

/** An agent acts for its own thread alone; the owner may look at and stop any. */
const ownThread = Effect.fn('browser-use own thread')(function* (threadId: string) {
  if (yield* ownerInPerson) return
  const { participant, scope } = yield* CurrentInvocation
  const guest = participant.kind === 'human' && participant.onBehalfOf === undefined
  if (!guest && scope.thread === threadId) return
  return yield* new ChromeRefused({ code: 'other-thread', message: 'That tab belongs to another thread.', hint: 'Use the id of your own thread.' })
})

/**
 * Narrower than `personOnly`, which any person on any channel passes. An answer or a lifted stop counts only when the
 * owner gives it on the NOTREcode page, outside any run: from a plan, an automation or a command line it is worth nothing.
 */
const byOwnerAlone = (what: string) => () =>
  Effect.gen(function* () {
    const { channel } = yield* CurrentInvocation
    const inRun = (yield* CurrentRunScope) !== undefined
    if ((yield* ownerInPerson) && channel === 'web' && !inRun) return Verdict.allow

    return Verdict.deny(`Only the owner can ${what}, on the card above the message box of that thread. Go on without the browser.`)
  })

const noSites =
  'Only listed sites are allowed and none is listed, so agents can open nothing. Add the first one in Settings, Plugins, Browser use, as `https://example.com`.'

const Titled = Schema.Struct({ title: Schema.String })
const titleOf = (threadId: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel

    return (yield* Schema.decodeUnknownEffect(Titled)(yield* kernel.invokeEncoded('threads.get', { thread: threadId }))).title
  }).pipe(Effect.orElseSucceed(() => threadId))

/** The person's own Chrome, for agents, through OpenCode Browse as its authors ship it: one tab per thread. */
export const browserUsePlugin = (
  options: {
    readonly sites?: ReadonlyArray<string>
    readonly onlyListedSites?: boolean
    readonly askFirst?: boolean
    readonly ownPage?: 'closed' | 'look only' | 'everything'
    readonly command?: string
  } = {},
) =>
  definePlugin({
    id: 'browser-use',
    version: '0.1.0',
    operations: Object.values(BrowserUse),
    setup: Effect.gen(function* () {
      const browse = makeBrowse({ command: options.command ?? 'browse', spawner: yield* ChildProcessSpawner.ChildProcessSpawner })
      const onlyListed = options.onlyListedSites ?? false
      const askFirst = options.askFirst ?? false
      const sessions = yield* makeSessions({
        browse,
        stops: yield* makeStops,
        sites: options.sites ?? [],
        onlyListed,
        askFirst,
        ownPage: options.ownPage ?? 'look only',
      })
      const own = { name: 'browse', strength: 'default' } as const
      const done = <E, R>(threadId: string, act: Effect.Effect<unknown, E, R>) => Effect.as(Effect.andThen(ownThread(threadId), act), { threadId })

      return [
        contribute(BrowserUse.answer).admit({ name: 'owner-alone', guard: byOwnerAlone('answer') }),
        contribute(BrowserUse.goOn).admit({ name: 'owner-alone', guard: byOwnerAlone('lift a stop') }),
        contribute(BrowserUse.status).impl({
          ...own,
          run: () =>
            Effect.map(browse.readiness, found => {
              const next = found.next ?? (onlyListed && sessions.sites.length === 0 ? noSites : null)
              return { ...found, ready: next === null, next, onlyListed, askFirst, sites: sessions.sites }
            }),
        }),
        contribute(BrowserUse.session).impl({
          ...own,
          run: ({ threadId }) =>
            Effect.andThen(
              ownThread(threadId),
              Effect.sync(() => ({ session: sessions.session(threadId) })),
            ),
        }),
        contribute(BrowserUse.watch).impl({ ...own, run: () => sessions.changes }),
        contribute(BrowserUse.answer).impl({ ...own, run: ({ threadId, id, answer }) => done(threadId, sessions.answer(threadId, id, answer)) }),
        contribute(BrowserUse.goOn).impl({ ...own, run: ({ threadId }) => done(threadId, sessions.goOn(threadId)) }),
        contribute(BrowserUse.open).impl({
          ...own,
          run: ({ threadId, url }) => done(threadId, sessions.open(threadId, url, titleOf(threadId))),
        }),
        contribute(BrowserUse.read).impl({ ...own, run: ({ threadId, find }) => Effect.andThen(ownThread(threadId), sessions.read(threadId, find)) }),
        contribute(BrowserUse.click).impl({ ...own, run: ({ threadId, ref }) => done(threadId, sessions.click(threadId, ref)) }),
        contribute(BrowserUse.fill).impl({ ...own, run: ({ threadId, ref, value }) => done(threadId, sessions.fill(threadId, ref, value)) }),
        contribute(BrowserUse.choose).impl({ ...own, run: ({ threadId, ref, value }) => done(threadId, sessions.choose(threadId, ref, value)) }),
        contribute(BrowserUse.press).impl({ ...own, run: ({ threadId, key }) => done(threadId, sessions.press(threadId, key)) }),
        contribute(BrowserUse.scroll).impl({ ...own, run: ({ threadId, by }) => done(threadId, sessions.scroll(threadId, by)) }),
        contribute(BrowserUse.wait).impl({ ...own, run: ({ threadId, text }) => Effect.andThen(ownThread(threadId), sessions.wait(threadId, text)) }),
        contribute(BrowserUse.back).impl({ ...own, run: ({ threadId }) => done(threadId, sessions.back(threadId)) }),
        contribute(BrowserUse.picture).impl({ ...own, run: ({ threadId }) => Effect.andThen(ownThread(threadId), sessions.picture(threadId)) }),
        contribute(BrowserUse.handOver).impl({ ...own, run: ({ threadId, reason }) => done(threadId, sessions.handOver(threadId, reason)) }),
        contribute(BrowserUse.stop).impl({
          ...own,
          run: ({ threadId }) =>
            done(
              threadId,
              Effect.flatMap(ownerInPerson, person => sessions.stop(threadId, person)),
            ),
        }),
        whenLoaded(exposeTools({ name: 'browser-use', entries: chromeExposures })),
        whenLoaded(
          contribute(threadsArchive).observe({
            name: 'end-chrome-session',
            tap: event => (event._tag === 'Succeeded' ? sessions.stop(event.output.id, false) : Effect.void),
          }),
        ),
        whenLoaded(
          contribute(threadsPurge).observe({
            name: 'end-purged-chrome-sessions',
            tap: event => (event._tag === 'Succeeded' ? Effect.forEach(event.input.threads, sessions.forget, { discard: true }) : Effect.void),
          }),
        ),
        ...attentionContributions(sessions),
        browserUseUi,
      ]
    }),
  })
