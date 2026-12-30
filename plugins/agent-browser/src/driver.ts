import { Effect, Option, Schema } from 'effect'
import { type browserInput, BrowserRefused } from './contracts.ts'
import type { Drawn } from './live.ts'
import { type BrowserPlace, type BrowserStep, type SidecarBody, SidecarConsole, SidecarNetwork, SidecarScreenshot, SidecarSnapshot } from './protocol.ts'
import { type BrowserSessionInfo, type BrowserSupervisor, type BrowserSupervisorOptions, makeBrowserSupervisor } from './supervisor.ts'

/**
 * The seam a driver implements, in NOTREcode terms: every method is one thread's browser, every failure is a
 * `BrowserRefused` that names the next step. A second adapter (Chrome DevTools MCP, agent-browser) implements this and
 * the operations below do not change; today there is one, the Playwright sidecar.
 */
interface BrowserDriver<R> {
  /** `person`: the address they typed themselves, answered once the page answers and not after what an agent does. */
  readonly navigate: (input: {
    readonly threadId: string
    readonly url: string
    readonly engine?: string | undefined
    readonly person?: boolean
  }) => Effect.Effect<void, BrowserRefused, R>
  /** Whether the thread's browser runs now; a read that never starts one. */
  readonly isOpen: (threadId: string) => Effect.Effect<boolean>
  readonly snapshot: (threadId: string) => Effect.Effect<typeof SidecarSnapshot.Type, BrowserRefused, R>
  readonly click: (input: { readonly threadId: string; readonly ref: string }) => Effect.Effect<void, BrowserRefused, R>
  readonly fill: (input: { readonly threadId: string; readonly ref: string; readonly value: string }) => Effect.Effect<void, BrowserRefused, R>
  readonly screenshot: (threadId: string) => Effect.Effect<string, BrowserRefused, R>
  readonly console: (threadId: string) => Effect.Effect<typeof SidecarConsole.Type, BrowserRefused, R>
  readonly network: (threadId: string) => Effect.Effect<typeof SidecarNetwork.Type, BrowserRefused, R>
  /** The pid and the profile directory of a thread's session: what a test and a diagnostics view read, never a payload. */
  readonly describe: (threadId: string) => Effect.Effect<BrowserSessionInfo, BrowserRefused, R>
  readonly history: (input: {
    readonly threadId: string
    readonly step: typeof BrowserStep.Type
    readonly person: boolean
  }) => Effect.Effect<void, BrowserRefused, R>
  readonly newTab: (threadId: string) => Effect.Effect<void, BrowserRefused, R>
  readonly selectTab: (threadId: string, tab: string) => Effect.Effect<void, BrowserRefused, R>
  readonly closeTab: (threadId: string, tab: string) => Effect.Effect<void, BrowserRefused, R>
  readonly viewport: (input: { readonly threadId: string; readonly width: number; readonly height: number }) => Effect.Effect<void, BrowserRefused, R>
  /** A person's pointer and keyboard, in the page's pixels. */
  readonly input: (input: typeof browserInput.input.Type) => Effect.Effect<void, BrowserRefused, R>
  /** Chrome's DevTools on a tab, and what its window says to the page. */
  readonly inspect: BrowserSupervisor['inspect']
  readonly inspecting: BrowserSupervisor['inspecting']
  readonly devToolsFile: BrowserSupervisor['devToolsFile']
  readonly place: (threadId: string) => Effect.Effect<BrowserPlace | undefined>
  readonly view: BrowserSupervisor['view']
  readonly drawn: (input: Drawn) => Effect.Effect<void>
  readonly isHeld: (threadId: string) => Effect.Effect<boolean>
  readonly hold: (threadId: string, held: boolean) => Effect.Effect<void, BrowserRefused>
  readonly close: (threadId: string) => Effect.Effect<void>
  readonly closeAll: Effect.Effect<void>
}

const decode = <A>(schema: Schema.Codec<A, unknown>, value: unknown, what: string) => {
  const decoded = Schema.decodeUnknownOption(schema)(value)
  if (Option.isSome(decoded)) return Effect.succeed(decoded.value)
  return Effect.fail(
    new BrowserRefused({
      message: `the browser sidecar answered an unexpected ${what}`,
      hint: 'Update the agent-browser plugin and restart it: a sidecar from another version talks a different wire.',
    }),
  )
}

/** The Playwright sidecar driver: one child process per thread, opened lazily by the supervisor. */
export const makeSidecarDriver = <R = never>(options: BrowserSupervisorOptions<R> = {}) =>
  Effect.map(makeBrowserSupervisor(options), supervisor => {
    const person = (threadId: string, body: SidecarBody) => Effect.asVoid(supervisor.call({ threadId, body, person: true }))
    const driver: BrowserDriver<R> = {
      navigate: ({ threadId, url, engine, person: byPerson }) =>
        Effect.asVoid(supervisor.call({ threadId, engine, person: byPerson, body: { method: byPerson === true ? 'visit' : 'navigate', url } })),
      isOpen: threadId => supervisor.isOpen(threadId),
      snapshot: threadId => Effect.flatMap(supervisor.call({ threadId, body: { method: 'snapshot' } }), value => decode(SidecarSnapshot, value, 'snapshot')),
      click: input => Effect.asVoid(supervisor.call({ threadId: input.threadId, body: { method: 'click', ref: input.ref } })),
      fill: input => Effect.asVoid(supervisor.call({ threadId: input.threadId, body: { method: 'fill', ref: input.ref, value: input.value } })),
      screenshot: threadId =>
        Effect.flatMap(supervisor.call({ threadId, body: { method: 'screenshot' } }), value =>
          Effect.map(decode(SidecarScreenshot, value, 'screenshot'), shot => shot.base64),
        ),
      console: threadId => Effect.flatMap(supervisor.call({ threadId, body: { method: 'console' } }), value => decode(SidecarConsole, value, 'console')),
      network: threadId => Effect.flatMap(supervisor.call({ threadId, body: { method: 'network' } }), value => decode(SidecarNetwork, value, 'network')),
      describe: threadId => supervisor.session(threadId),
      history: input => Effect.asVoid(supervisor.call({ ...input, body: { method: 'history', step: input.step, person: input.person } })),
      newTab: threadId => person(threadId, { method: 'newTab' }),
      selectTab: (threadId, tab) => person(threadId, { method: 'selectTab', tab }),
      closeTab: (threadId, tab) => person(threadId, { method: 'closeTab', tab }),
      viewport: ({ threadId, width, height }) => person(threadId, { method: 'viewport', width, height }),
      input: supervisor.input,
      inspect: supervisor.inspect,
      inspecting: supervisor.inspecting,
      devToolsFile: supervisor.devToolsFile,
      place: supervisor.place,
      view: supervisor.view,
      drawn: supervisor.drawn,
      isHeld: supervisor.isHeld,
      hold: supervisor.hold,
      close: threadId => supervisor.close(threadId),
      closeAll: supervisor.closeAll,
    }
    return driver
  })
