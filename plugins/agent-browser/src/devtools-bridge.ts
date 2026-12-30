import { Option, Schema } from 'effect'
import { webHostOf } from './address.ts'

/**
 * Chrome's own DevTools on one page, without a debugging port: what the DevTools window asks goes through here to the
 * session the sidecar holds on that page, and the page's answers and events go back. The window is Chromium's code, yet
 * it shows what a page wrote, so only what an inspected page needs is passed on: never the browser around it, another
 * tab, or a file of this machine.
 *
 * The sidecar's child loads this file before any kernel exists: it imports `effect` and the address rules.
 */

/** The parts of the protocol that are about a page. `Target` is not among them: see `answered` and `Target.setAutoAttach`. */
const pageDomains = new Set([
  'Accessibility',
  'Animation',
  'Audits',
  'Autofill',
  'BackgroundService',
  'CSS',
  'CacheStorage',
  'DOM',
  'DOMDebugger',
  'DOMSnapshot',
  'DOMStorage',
  'Debugger',
  'DeviceAccess',
  'DeviceOrientation',
  'Emulation',
  'EventBreakpoints',
  'FedCm',
  'Fetch',
  'HeapProfiler',
  'IO',
  'IndexedDB',
  'Input',
  'Inspector',
  'LayerTree',
  'Log',
  'Media',
  'Memory',
  'Network',
  'Overlay',
  'Page',
  'Performance',
  'PerformanceTimeline',
  'Preload',
  'Profiler',
  'Runtime',
  'Schema',
  'Security',
  'ServiceWorker',
  'Storage',
  'Tracing',
  'WebAudio',
  'WebAuthn',
])
/** About a page, and yet they reach the files of the machine the browser runs on. */
const reachesFiles = new Set(['DOM.setFileInputFiles', 'Page.setDownloadBehavior'])
/** They load an address of the caller's choice, which has to be a web one. */
const loadsAddress = new Set(['Page.navigate', 'Network.loadNetworkResource'])
/** Asked by every DevTools window about the browser's other tabs: answered here, with nothing. */
const answered = new Set(['Target.setDiscoverTargets', 'Target.setRemoteLocations'])

const Params = Schema.Record(Schema.String, Schema.Unknown)
type Params = typeof Params.Type

const Command = Schema.Struct({ id: Schema.Int, method: Schema.String, params: Schema.optional(Params), sessionId: Schema.optional(Schema.String) })
type Command = typeof Command.Type

/** What a page says: an answer has an `id`, an event a `method`. */
const PageMessage = Schema.Struct({
  id: Schema.optional(Schema.Int),
  method: Schema.optional(Schema.String),
  params: Schema.optional(Params),
  result: Schema.optional(Schema.Unknown),
  error: Schema.optional(Schema.Unknown),
})
type PageMessage = typeof PageMessage.Type

const decodeCommand = Schema.decodeUnknownOption(Schema.fromJsonString(Command))
const decodePageMessage = Schema.decodeUnknownOption(Schema.fromJsonString(PageMessage))

/** Why a command is not passed on; `undefined` when it is. */
export const refusedCommand = (method: string, params: Params = {}) => {
  if (method === 'Target.setAutoAttach' || method === 'Target.getTargetInfo' || method === 'Target.detachFromTarget') return undefined
  if (!pageDomains.has(method.split('.')[0] ?? '') || reachesFiles.has(method)) return `${method} is not available in this browser`
  const { url } = params
  if (loadsAddress.has(method) && (typeof url !== 'string' || webHostOf(url) === undefined)) return `${method} opens web addresses only`

  return undefined
}

/** Whether a command takes the page elsewhere on the person's behalf, as their click in the page would. */
const isPersonsAct = ({ method, params = {} }: Command) =>
  method === 'Page.navigate' || method === 'Page.navigateToHistoryEntry' || (method === 'Runtime.evaluate' && params['userGesture'] === true)

/** Ids of the envelopes made here, far above the ones a DevTools window counts up to. */
const firstOwnId = 1_000_000_000
/** Longest message passed on: past it a picture or a download would fill the server's memory and the connection. */
const MESSAGE_CAP = 24_000_000

interface BridgeOptions {
  /** The protocol session on the page. */
  readonly session: { send(method: string, params: Params): Promise<object> }
  /** Hands one message of the page to the DevTools window. */
  readonly say: (text: string) => void
  readonly onPersonActs: () => void
}

export const makeDevToolsBridge = ({ session, say, onPersonActs }: BridgeOptions) => {
  /** The frames and workers of the page that have a session of their own, each with the one it was reached through. */
  const parents = new Map<string, string | undefined>()
  let ownId = firstOwnId

  const tell = (message: PageMessage, sessionId: string | undefined) => {
    const text = JSON.stringify(sessionId === undefined ? message : { ...message, sessionId })
    if (text.length <= MESSAGE_CAP) return say(text)
    // An event that is too large is left out; an answer is waited for, so it says why it does not come.
    if (message.id !== undefined) tell({ id: message.id, error: { code: -32_000, message: 'the answer is too large to show here' } }, sessionId)
  }

  /** One message of the page, or of a frame or worker in it, taken out of the envelopes it came in. */
  const fromPage = (message: PageMessage, from?: string): void => {
    const { sessionId, message: inner } = message.params ?? {}
    if (typeof sessionId === 'string') {
      if (message.method === 'Target.receivedMessageFromTarget') {
        const unwrapped = Option.getOrUndefined(decodePageMessage(inner))
        if (unwrapped !== undefined) fromPage(unwrapped, sessionId)
        return
      }
      if (message.method === 'Target.attachedToTarget') parents.set(sessionId, from)
      if (message.method === 'Target.detachedFromTarget') parents.delete(sessionId)
    }
    if (message.id === undefined || message.id < firstOwnId) tell(message, from)
  }

  const deliver = async ({ id, method, params = {} }: Command, to: string | undefined): Promise<void> => {
    if (to === undefined) {
      await session.send(method, params).then(
        result => fromPage({ id, result }),
        error => fromPage({ id, error: { code: -32_000, message: error instanceof Error ? error.message : String(error) } }),
      )
      return
    }
    ownId += 1
    const envelope = { id: ownId, method: 'Target.sendMessageToTarget', params: { sessionId: to, message: JSON.stringify({ id, method, params }) } }
    await deliver(envelope, parents.get(to))
  }

  return {
    fromPage,
    /** One message of the DevTools window. */
    fromWindow: (text: string) => {
      const command = Option.getOrUndefined(decodeCommand(text))
      if (command === undefined) return
      const { id, method, params, sessionId } = command
      if (answered.has(method)) return tell({ id, result: {} }, sessionId)
      const refused = refusedCommand(method, params)
      if (refused !== undefined) return tell({ id, error: { code: -32_000, message: refused } }, sessionId)
      if (isPersonsAct(command)) onPersonActs()
      // Playwright's session has no room for a second level: frames and workers answer in envelopes instead.
      void deliver(method === 'Target.setAutoAttach' ? { ...command, params: { ...params, flatten: false } } : command, sessionId)
    },
  }
}
