/* oxlint-disable antislop/no-export-bag -- this module is the web boot seam's contract: the `WebBoot` a checkout registers, and the one registration it calls; the helpers are named as the browser harness names them, so no call site gains a hop. */
import type { NodeServices } from '@effect/platform-node/NodeServices'
import type { Locator, Page, WebSocketRoute } from '@playwright/test'
import type { TransportClient } from '@notrecode/transport/client'
import type { Effect, Layer, Schema, Scope } from 'effect'

export interface Viewport {
  readonly name: string
  readonly width: number
  readonly height: number
  /** The page's `prefers-color-scheme`; omitted means Chromium's default (light). */
  readonly colorScheme?: 'light' | 'dark'
  /** A phone's touch screen: touch events and `(hover: none)`, so a tap is not a hover. */
  readonly touch?: boolean
}

interface Shoot {
  (page: Page, name: string): WebEffect<void>
}

interface SessionPaths {
  readonly root: string
  readonly dev: string
  readonly artifacts: string
  readonly shoot: Shoot
}

interface SessionOptions {
  readonly devArgs?: ReadonlyArray<string>
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Chromium flags; `webmcpBrowser` turns on the WebMCP API (`document.modelContext`). */
  readonly browserArgs?: ReadonlyArray<string>
  /** The folder this browser chose last for a new thread. */
  readonly lastFolder?: string
  /** Where screenshots go (`paths.artifacts` and `paths.shoot`); absent means the app's own `apps/web/artifacts`. */
  readonly artifacts?: string
  /** `vite` for a test that reads modules through Vite or edits a source; every other session gets the page built once per content. */
  readonly page?: 'built' | 'vite'
  /** `own` for a test about the server's process; every other session may get one that already served another home. */
  readonly server?: 'warm' | 'own'
}

interface WebSession {
  readonly paths: SessionPaths
  readonly open: (
    viewport: Viewport,
    options?: { readonly as?: string; readonly navigationTimeout?: number; readonly serviceWorkers?: 'allow' | 'block' },
  ) => WebEffect<Page>
  readonly openAt: (
    viewport: Viewport,
    path: string,
    options?: {
      readonly serviceWorkers?: 'allow' | 'block'
      readonly navigationTimeout?: number
      /** Listeners a test attaches before the first request of the page: a request made while it loads is seen too. */
      readonly beforeLoad?: (page: Page) => void
    },
  ) => WebEffect<Page>
  readonly pageErrors: ReadonlyArray<string>
  readonly home: string
  /** One operation on the running server with the page's own rights: how a test puts its data in place without starting a `notre`. */
  readonly invoke: (operation: string, input: Schema.Json) => Effect.Effect<Schema.Json>
}

/** The checkout paths a plugin test may name (`repositoryRootOf` reads them, never a dependency on the app). */
interface CheckoutPaths {
  readonly root: string
  readonly web: string
  readonly cliMain: string
  readonly cliBuild: string
  readonly webBuild: string
}

interface SeamCaller {
  (operation: string, input: Schema.Json): Effect.Effect<{ readonly ok: boolean; readonly body: Schema.Json }, never, never>
}

interface SeamPageTool {
  readonly name: string
  readonly title?: string
  readonly description?: string
  readonly readOnly: boolean
  readonly consequential: boolean
  readonly inputSchema?: Schema.Json
}

interface SeamToolResult {
  readonly isError: boolean
  readonly content: ReadonlyArray<{ readonly text: string }>
  readonly structuredContent: Schema.Json | undefined
}

interface SeamPageTools {
  readonly pairing: string
  readonly call: (tool: string, input?: Schema.Json) => Effect.Effect<SeamToolResult, never, never>
  readonly list: Effect.Effect<ReadonlyArray<SeamPageTool>, never, never>
  readonly request: SeamCaller
}

type ScriptedFailure = 'rate-limited' | 'overloaded' | 'server' | 'auth' | 'quota' | 'invalid-request'

/** The JSON form of one scripted model turn, as `plugins/models` writes it. */
interface SerializedTurn {
  readonly match?: string
  readonly reasoning?: ReadonlyArray<string>
  readonly text?: ReadonlyArray<string>
  readonly toolCalls?: ReadonlyArray<{ readonly id?: string; readonly name: string; readonly params: Schema.Json }>
  readonly usage?: {
    readonly inputTokens: number
    readonly outputTokens: number
    readonly cachedTokens?: number
    readonly reasoningTokens?: number
  }
  readonly fail?: ScriptedFailure
  readonly failAfterParts?: ScriptedFailure
}

/** The services every browser test provides through `platform` or its own scope. */
type WebServices = NodeServices | Scope.Scope

type WebEffect<A> = Effect.Effect<A, unknown, WebServices>

type WaitState = 'attached' | 'detached' | 'visible' | 'hidden'

export interface WebPaletteTools {
  readonly answer: (
    client: TransportClient,
    request: Schema.Json,
  ) => Effect.Effect<{ readonly _tag: string; readonly state?: string | undefined; readonly message?: string | undefined }, never, never>
}

export interface WebSceneCapture {
  readonly capturing: boolean
  readonly sceneClock: number
  readonly captureViewport: (width: '1280' | '390') => { readonly width: number; readonly height: number }
  readonly captureLink: (scene: string, viewport: '1280' | '390', scheme?: 'light' | 'dark') => string
  readonly capturePicture: (page: Page, viewport: '1280' | '390') => WebEffect<Uint8Array>
  readonly serveSandbox: () => WebEffect<{ readonly url: string; readonly port: number }>
}

interface WebServedSession {
  readonly call: (participant: string, operation: string, body: Schema.Json) => Effect.Effect<string, never, never>
  readonly loginLink: (participant: string) => Effect.Effect<string, never, never>
  readonly open: (viewport: Viewport, label: string) => WebEffect<Page>
  readonly pageErrors: Array<string>
  /** The folder the server runs in, for a test that seeds files. */
  readonly project: string
}

/** What a checkout's `apps/web/test/web-boot.ts` registers: the browser harness a plugin's `test/` drives. */
export interface WebBoot {
  readonly platform: Layer.Layer<NodeServices>
  readonly desktop: Viewport
  readonly phone: Viewport
  readonly bothViewports: ReadonlyArray<Viewport>
  readonly modKey: string
  readonly webmcpBrowser: ReadonlyArray<string>
  readonly openSession: (script: string, options?: SessionOptions) => WebEffect<WebSession>
  /**
   * `openSession` without a browser: for a claim about content, state, commands, the address or keys, never about layout.
   * `browserArgs` counts only when the pictures are taken, in a real browser.
   */
  readonly openLiveSession: (script: string, options?: SessionOptions) => WebEffect<WebSession>
  /** The time one case of `openLiveSession` may take: a server's boot, and a browser's when the pictures are taken. */
  readonly liveTimeout: number
  readonly checkout: WebEffect<CheckoutPaths>
  readonly openSettings: (page: Page, viewport: Viewport) => WebEffect<void>
  readonly openThreads: (page: Page, viewport: Viewport) => WebEffect<void>
  readonly openMenu: (page: Page, viewport: Viewport) => WebEffect<void>
  readonly openRowMenu: (page: Page, row: Locator) => WebEffect<void>
  readonly listOption: (page: Page, value: string) => WebEffect<void>
  readonly settingsTab: (page: Page, name: string) => WebEffect<void>
  readonly pickOption: (page: Page, id: string, value: string) => WebEffect<void>
  readonly fill: (page: Page, selector: string, value: string) => WebEffect<void>
  readonly press: (page: Page, selector: string, key: string) => WebEffect<void>
  readonly pressKey: (page: Page, key: string) => WebEffect<void>
  readonly click: (page: Page, role: 'button' | 'tab', name: string) => WebEffect<void>
  readonly text: (page: Page, selector: string) => WebEffect<string>
  readonly count: (page: Page, selector: string, text: string) => WebEffect<number>
  readonly seeText: (page: Page, selector: string, text: string) => WebEffect<void>
  readonly seeCount: (page: Page, selector: string, total: number) => WebEffect<void>
  readonly seeAttached: (page: Page, selector: string) => WebEffect<void>
  readonly seeGone: (page: Page, selector: string) => WebEffect<void>
  /** Shows the bands folded into the thread's one line; `within` names the panel when the page has several. */
  readonly openStatus: (page: Page, within?: string, shows?: string) => WebEffect<void>
  /** Opens Status and the queue's row in it, which stands folded until a person opens it. */
  readonly openQueue: (page: Page, within?: string) => WebEffect<void>
  /** `route.onMessage` with every joined call of the page handed over as a message of its own. */
  readonly onCalls: (route: WebSocketRoute, handle: (message: string | Buffer) => void) => void
  /** Closes a phone's Status sheet by its own button. */
  readonly closeStatus: (page: Page, within?: string) => WebEffect<void>
  readonly seeVisible: (page: Page, selector: string, timeout?: number) => WebEffect<void>
  /** Lets in the browser a named person's link bound (multiplayer D66): reads its two words and hands them to `approve`. */
  readonly letGuestIn: <E, R>(page: Page, approve: (code: string) => Effect.Effect<unknown, E, R>) => Effect.Effect<void, E, R>
  /** Folds the context column on this device and reloads, so a header's bar draws as on a device that folded it. */
  readonly foldContextColumn: (page: Page) => WebEffect<void>
  /** Opens a finished run's "Worked for" folds and the call groups in them, so a case can read its tool rows. */
  readonly openFolds: (page: Page) => WebEffect<void>
  readonly waitStep: (options: {
    readonly page: Page
    readonly step: string
    readonly locator: Locator
    readonly state?: WaitState
    readonly timeout?: number
  }) => WebEffect<void>
  readonly composerValue: (locator: Locator) => Promise<string>
  readonly pairedTools: (page: Page, viewport: Viewport) => WebEffect<SeamPageTools>
  readonly notreCli: (home: string, args: ReadonlyArray<string>) => WebEffect<string>
  /** An executable that only exits 0, gone with the test's scope: an account's CLI that counts as installed on any host. */
  readonly stubCli: (name: string) => WebEffect<string>
  /** Puts a session's home back to a first run: unsets the `approvals.mode` a dev config answers, so the first-run card shows. */
  readonly clearApprovalsChoice: (home: string) => WebEffect<string>
  readonly runPageCommand: (options: { readonly page: Page; readonly command: string; readonly input?: Schema.Json }) => WebEffect<SeamToolResult>
  readonly openPanel: (options: { readonly page: Page; readonly kind: string; readonly params?: Schema.Json }) => WebEffect<SeamToolResult>
  /** Picks a palette row as a person does; any other proof runs the command (`runPageCommand`). */
  readonly paletteRow: (options: { readonly page: Page; readonly query: string; readonly value: string }) => WebEffect<void>
  readonly servedBundle: WebEffect<string>
  /** The run's built `notre.mjs`, for a test that starts `notre` as a child without a claim about the start from source. */
  readonly builtCli: WebEffect<string>
  readonly setupLeft: <C extends object>(
    config: C & { readonly plugins?: { readonly builtin?: object } },
  ) => C & { readonly plugins: { readonly builtin?: object } }
  readonly scriptedTurns: (turns: ReadonlyArray<SerializedTurn>) => string
  readonly shootInto: (options: { readonly directory: string }) => (page: Page, name: string, area?: string) => WebEffect<void>
  readonly writeScreenshotReported: (options: { readonly file: string; readonly bytes: Uint8Array }) => WebEffect<void>
  readonly openPhonePanel: (page: Page, viewport: Viewport, name: string) => WebEffect<void>
  readonly pointAtServer: (page: Page, wsUrl: string) => WebEffect<void>
  readonly stopSupervisorOnClose: (options: { readonly home: string; readonly cli?: string }) => WebEffect<void>
  readonly servedSession: (options?: {
    readonly guests?: ReadonlyArray<string>
    readonly plugins?: Readonly<Record<string, { readonly enabled?: boolean; readonly config: object }>>
    readonly script?: string
    readonly browserArgs?: ReadonlyArray<string>
    /** `owner` signs in as the installation's owner, not as a paired device held to `server.expose`. */
    readonly mintedOwner?: boolean
  }) => WebEffect<WebServedSession>
  readonly startServe: (options: {
    readonly bundle: string
    readonly home: string
    readonly cwd: string
    readonly env: Readonly<Record<string, string>>
    readonly ownerPipe?: boolean
  }) => WebEffect<{ readonly url: string; readonly child: { readonly kill: () => Effect.Effect<void, unknown> } }>
  readonly paletteTools: WebPaletteTools
  readonly sceneCapture: WebSceneCapture
  readonly seePopoverContract: (options: { readonly page: Page; readonly trigger: Locator; readonly name: string }) => WebEffect<void>
  readonly behindCheckout: (incoming: ReadonlyArray<string | { readonly message: string; readonly at: number }>) => WebEffect<string>
  readonly git: (cwd: string, ...args: ReadonlyArray<string>) => WebEffect<string>
}

let registered: WebBoot | undefined

/** The web boot a checkout registers once, before a plugin test drives the app. */
export const registerWebBoot = (candidate: WebBoot): void => {
  registered = candidate
}

/** The registered boot, when a checkout loaded it. */
export const registeredWebBoot = (): WebBoot | undefined => registered
