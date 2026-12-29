import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { personOnlyPlugin } from '@notrecode/runtime-contracts/person-only'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { Effect, Fiber, FileSystem, Path, Queue, Result, Schema, Stream } from 'effect'
import { browseVersion } from '../src/version.ts'
import { type ChromeSession, ChromeRefused, BrowserUse } from '../src/contracts.ts'
import { browserUsePlugin } from '../src/plugin.ts'

export const site = 'https://shop.example'

/** The owner on the NOTREcode page, and the agent of thread `t1`. */
export const owner: Invocation = human('owner', { channel: 'web' })
export const agentOf = (thread: string): Invocation => agent('agent:default', { scope: { thread }, onBehalfOf: owner.participant })

/** What the agent gets for an action: the code of a refusal by the plugin, or the kernel's own name for one by a guard. */
export const refusal = <A, E extends { readonly _tag: string }>(act: Effect.Effect<A, E>) =>
  Effect.map(Effect.result(act), result => {
    if (Result.isSuccess(result)) return 'done'
    return Schema.is(ChromeRefused)(result.failure) ? result.failure.code : result.failure._tag
  })

/** The registry of tools a server has, empty: what the thread and run plugins need to boot. */
export const exposureBase = definePlugin({
  id: 'exposure-base',
  version: '1.0.0',
  operations: [toolsExposed],
  setup: Effect.succeed([contribute(toolsExposed).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

/** The database the plugin keeps stops in, new for each test. */
export const database = temporaryDatabase('browser-use.db')

const Page = Schema.Struct({
  version: Schema.String,
  /** The version of Browse that runs in the background; null: none runs, as right after its install. */
  relay: Schema.NullOr(Schema.String),
  extension: Schema.NullOr(Schema.String),
  connected: Schema.Boolean,
  tab: Schema.NullOr(Schema.String),
  url: Schema.String,
  title: Schema.String,
  outline: Schema.Array(Schema.String),
  /** Whether it is NOTREcode's own page, as far as Browse can tell. */
  ownPage: Schema.Literals(['yes', 'no', 'unknown', 'loading']),
  /** How many password, code or card fields the page shows, and what Browse says when it cannot tell. */
  privateFields: Schema.Int,
  waitFails: Schema.optionalKey(Schema.String),
  /** Why the tab is gone, in Browse's words, for the next call; or for the one of `tool` that runs. */
  gone: Schema.NullOr(Schema.String),
  during: Schema.NullOr(Schema.Struct({ tool: Schema.String, says: Schema.String })),
  handoff: Schema.String,
})
type Page = typeof Page.Type
const PageFile = Schema.fromJsonString(Page)
const Call = Schema.fromJsonString(Schema.Struct({ name: Schema.String, input: Schema.Record(Schema.String, Schema.Json) }))

const firstPage: Page = {
  version: browseVersion,
  relay: browseVersion,
  extension: browseVersion,
  connected: true,
  tab: null,
  url: 'about:blank',
  title: 'Shop',
  outline: [
    '- link "Orders" [ref=e1]',
    '- button "Pay now" [ref=e2]',
    '- textbox "Name" [ref=e3]',
    '- textbox "Card number" [ref=e4]',
    '- combobox "Size" [ref=e5 selected="S" 3 options]',
  ],
  ownPage: 'no',
  privateFields: 0,
  gone: null,
  during: null,
  handoff: 'continued',
}

/** A `browse` command of this test alone: the page it answers from, what the person in Chrome does to it, and what it ran. */
export const standIn = Effect.fn('test browse')(function* (page: Partial<Page> = {}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const folder = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-browser-use-' })
  const script = yield* path.fromFileUrl(new URL('fixtures/fake-browse.mjs', import.meta.url))
  const command = path.join(folder, 'browse')
  const state = path.join(folder, 'state.json')
  yield* fs.writeFileString(command, `#!/bin/sh\nexec node '${script}' '${folder}' "$@"\n`)
  yield* fs.chmod(command, 0o755)
  const write = (next: Page) => Effect.flatMap(Schema.encodeEffect(PageFile)(next), text => fs.writeFileString(state, text))
  yield* write({ ...firstPage, ...page })

  return {
    command,
    /** Changes the page, or what the person did in Chrome. */
    now: (change: Partial<Page>) =>
      Effect.gen(function* () {
        const before = yield* Schema.decodeUnknownEffect(PageFile)(yield* fs.readFileString(state))
        yield* write({ ...before, ...change })
      }),
    /** The tools Browse ran, in order. */
    ran: Effect.gen(function* () {
      const file = path.join(folder, 'calls.jsonl')
      if (!(yield* fs.exists(file))) return []
      const lines = (yield* fs.readFileString(file)).trim().split('\n')
      return yield* Effect.forEach(lines, line => Schema.decodeUnknownEffect(Call)(line))
    }),
  }
})

/** The owner's side of what the agent of a thread asks, on a kernel that runs the plugin. */
export const sidesOf = Effect.fn('test sides')(function* (kernel: KernelShape, threadId = 't1') {
  const changes = yield* Queue.unbounded<void>()
  yield* kernel.stream(BrowserUse.watch, {}).pipe(
    Stream.provideService(CurrentInvocation, owner),
    Stream.runForEach(() => Queue.offer(changes, undefined)),
    Effect.forkScoped({ startImmediately: true }),
  )
  const session = kernel.invoke(BrowserUse.session, { threadId }).pipe(
    withInvocation(owner),
    Effect.map(answer => answer.session),
  )
  /** The question on the card, waited for on the plugin's own signal. */
  const question: Effect.Effect<Extract<ChromeSession, { readonly _tag: 'Asking' }>, Effect.Error<typeof session>> = Effect.flatMap(session, now =>
    now._tag === 'Asking'
      ? Effect.succeed(now)
      : Effect.andThen(
          Queue.take(changes),
          Effect.suspend(() => question),
        ),
  )
  const answer = (said: 'yes' | 'no') =>
    Effect.flatMap(question, ({ id }) => kernel.invoke(BrowserUse.answer, { threadId, id, answer: said }).pipe(withInvocation(owner)))
  /** Runs an agent's action that asks, with the owner's answer to it. */
  const asked = <A, E>(act: Effect.Effect<A, E>, said: 'yes' | 'no') =>
    Effect.gen(function* () {
      const running = yield* Effect.forkChild(Effect.result(act), { startImmediately: true })
      yield* answer(said)
      return yield* Fiber.join(running)
    })

  return { kernel, session, question, answer, asked }
})

/** That command, the plugin that runs it with the settings a person starts with, and the owner's side of what an agent asks. */
export const chrome = Effect.fn('test chrome')(function* (
  options: {
    readonly sites?: ReadonlyArray<string>
    /** What a person may switch on: only the listed sites, and a question before the first page and each button. */
    readonly onlyListedSites?: boolean
    readonly askFirst?: boolean
    readonly ownPage?: 'closed' | 'look only' | 'everything'
    readonly page?: Partial<Page>
    /** A command another plugin already ran: what NOTREcode finds after a restart. */
    readonly browse?: Effect.Success<ReturnType<typeof standIn>>
  } = {},
) {
  const { command, now, ran } = options.browse ?? (yield* standIn(options.page))
  const { sites = [], onlyListedSites = false, askFirst = false } = options
  const kernel = yield* makeKernel([
    personOnlyPlugin,
    browserUsePlugin({ sites, onlyListedSites, askFirst, command, ...(options.ownPage ? { ownPage: options.ownPage } : {}) }),
  ])

  return { ...(yield* sidesOf(kernel)), now, ran }
})
