import { Schema } from 'effect'

/**
 * The supervisor/sidecar wire: one JSON object per line over the child's stdin and stdout. Every frame is decoded with
 * this Schema on both sides, so a sidecar that answers something else fails as a refusal instead of reaching a caller as
 * data.
 *
 * This module imports `effect` and nothing of NOTREcode's own: the child imports it too, and a child runs before any
 * kernel exists. The operation contracts (src/contracts.ts) build on these shapes.
 */
export const BrowserNode = Schema.Struct({ ref: Schema.String, role: Schema.String, name: Schema.String })
export const BrowserConsoleEntry = Schema.Struct({ kind: Schema.String, text: Schema.String })
export const BrowserNetworkEntry = Schema.Struct({ url: Schema.String, method: Schema.String, status: Schema.Int })

const Coordinate = Schema.Finite
const MouseButton = Schema.Literals(['left', 'middle', 'right'])

/**
 * What a person does on the live view, in the page's own pixels. `KeyDown` and `KeyUp` carry the key as the keyboard
 * names it (`a`, `Enter`, `ControlOrMeta`), `Text` what an input method, a paste or a phone keyboard typed as a whole.
 */
export const BrowserInputEvent = Schema.Union([
  Schema.TaggedStruct('Move', { x: Coordinate, y: Coordinate }),
  Schema.TaggedStruct('Down', { x: Coordinate, y: Coordinate, button: MouseButton, clicks: Schema.Int }),
  Schema.TaggedStruct('Up', { x: Coordinate, y: Coordinate, button: MouseButton, clicks: Schema.Int }),
  Schema.TaggedStruct('Wheel', { x: Coordinate, y: Coordinate, dx: Coordinate, dy: Coordinate }),
  Schema.TaggedStruct('KeyDown', { key: Schema.String }),
  Schema.TaggedStruct('KeyUp', { key: Schema.String }),
  Schema.TaggedStruct('Text', { text: Schema.String }),
])
export type BrowserInputEvent = typeof BrowserInputEvent.Type

/**
 * Where a thread's browser comes from: one this machine starts (`Launch`), or one that already
 * runs, reached over the Chrome DevTools Protocol (`Connect`). `fresh`
 * opens a context of its own there, without the logins of the person who uses that browser.
 */
export const BrowserTarget = Schema.Union([
  Schema.TaggedStruct('Launch', {}),
  Schema.TaggedStruct('Connect', { endpoint: Schema.String, fresh: Schema.Boolean }),
])
export type BrowserTarget = typeof BrowserTarget.Type

/** The video codecs pictures travel in, best first, by the name WebCodecs knows each of them by. */
export const videoCodecs = { av1: 'av01.0.12M.08', vp9: 'vp09.00.51.08' } as const

/**
 * How the colours of a picture are written: as in a JPEG, also in a video made from those; or in the narrow range of a film
 * when the page's own browser makes the video, by BT.601 when the processor drew the page and by BT.709 when a graphics
 * card did.
 */
const PictureColours = Schema.Literals(['jpeg', 'bt601', 'bt709'])
export type PictureColours = typeof PictureColours.Type

/** The same for a decoder. A VP9 picture does not say so itself: without this, light grey shows as white. */
export const videoColours = (colours: PictureColours) =>
  ({
    fullRange: colours === 'jpeg',
    matrix: colours === 'bt709' ? 'bt709' : 'smpte170m',
    primaries: 'bt709',
    transfer: 'iec61966-2-1',
  }) as const
export const VideoCodec = Schema.Literals(['av1', 'vp9'])
export type VideoCodec = typeof VideoCodec.Type
/** `jpeg` for a viewer that shows no video, and where no video can be made: each picture whole, so a page that moves comes in light ones. */
export const PictureCodec = Schema.Literals(['jpeg', 'av1', 'vp9'])
export type PictureCodec = typeof PictureCodec.Type

/** `Reload`, `Back` and `Forward`, as a browser's own buttons do. */
export const BrowserStep = Schema.Literals(['back', 'forward', 'reload'])

const bodies = {
  /** First request of every sidecar, on stdin and never in argv: an endpoint can hold a token. */
  open: Schema.Struct({
    method: Schema.Literal('open'),
    target: BrowserTarget,
    /** Whether its pictures may leave as video: a browser started here is then one that makes it itself. */
    video: Schema.Boolean,
    /** Whether a graphics card of this machine may draw the pages of such a browser. */
    gpu: Schema.Boolean,
  }),
  navigate: Schema.Struct({ method: Schema.Literal('navigate'), url: Schema.String }),
  /** The address a person typed: answered once the page answers, without waiting for what an agent does. */
  visit: Schema.Struct({ method: Schema.Literal('visit'), url: Schema.String }),
  click: Schema.Struct({ method: Schema.Literal('click'), ref: Schema.String }),
  fill: Schema.Struct({ method: Schema.Literal('fill'), ref: Schema.String, value: Schema.String }),
  input: Schema.Struct({ method: Schema.Literal('input'), events: Schema.Array(BrowserInputEvent) }),
  history: Schema.Struct({ method: Schema.Literal('history'), step: BrowserStep, person: Schema.Boolean }),
  newTab: Schema.Struct({ method: Schema.Literal('newTab') }),
  selectTab: Schema.Struct({ method: Schema.Literal('selectTab'), tab: Schema.String }),
  closeTab: Schema.Struct({ method: Schema.Literal('closeTab'), tab: Schema.String }),
  viewport: Schema.Struct({ method: Schema.Literal('viewport'), width: Schema.Int, height: Schema.Int }),
  /**
   * Whether somebody looks: pictures are captured and sent only then. `sharp` when one of them has a screen of two pixels a
   * point, `codec` what they can all show. `upTo` counts the pictures of this browser from its start: no more than that many
   * are sent. `keys` counts how often one was asked for that needs no picture before it.
   */
  watch: Schema.Struct({
    method: Schema.Literal('watch'),
    on: Schema.Boolean,
    sharp: Schema.Boolean,
    codec: PictureCodec,
    upTo: Schema.Int,
    keys: Schema.Int,
  }),
  /** Opens Chrome's DevTools on a tab for a window named `window`; answers which copy of its files that window loads. */
  inspect: Schema.Struct({ method: Schema.Literal('inspect'), window: Schema.String, tab: Schema.String }),
  /** What that DevTools window says to the page, in its order. */
  inspecting: Schema.Struct({ method: Schema.Literal('inspecting'), window: Schema.String, messages: Schema.Array(Schema.String) }),
  inspected: Schema.Struct({ method: Schema.Literal('inspected'), window: Schema.String }),
  plain: Schema.Struct({ method: Schema.Literals(['snapshot', 'screenshot', 'console', 'network', 'close']) }),
}

export const SidecarBody = Schema.Union(Object.values(bodies))
export type SidecarBody = typeof SidecarBody.Type

export const SidecarRequest = Schema.Struct({ id: Schema.Int, body: SidecarBody })
export type SidecarRequest = typeof SidecarRequest.Type

const BrowserTab = Schema.Struct({ id: Schema.String, url: Schema.String, title: Schema.String })

/** What the browser shows now: its tabs, the one in front, and the size its page is laid out in. */
export const BrowserPlace = Schema.Struct({
  tabs: Schema.Array(BrowserTab),
  active: Schema.String,
  loading: Schema.Boolean,
  width: Schema.Int,
  height: Schema.Int,
})
export type BrowserPlace = typeof BrowserPlace.Type

/** One picture of the page, with the size of the page it shows. */
export const BrowserFrame = Schema.Struct({
  codec: PictureCodec,
  /** Shows by itself. Any other picture is what changed since the one before it. */
  key: Schema.Boolean,
  /** In base64. */
  data: Schema.String,
  colours: PictureColours,
  width: Schema.Int,
  height: Schema.Int,
  /** Whether the page had a picture before this one that nobody had room for. */
  held: Schema.Boolean,
})
export type BrowserFrame = typeof BrowserFrame.Type

/** What the sidecar says unasked, between its replies. */
export const SidecarEvent = Schema.Union([
  Schema.Struct({ event: Schema.Literal('place'), place: BrowserPlace }),
  Schema.Struct({ event: Schema.Literal('frame'), frame: BrowserFrame }),
  /** No video can be made here, or not fast enough: pictures go as JPEG until it is tried again. */
  Schema.Struct({ event: Schema.Literal('videoOff'), why: Schema.String }),
  /** What the page says to a DevTools window; `null` once its tab is gone. */
  Schema.Struct({ event: Schema.Literal('devtools'), window: Schema.String, text: Schema.NullOr(Schema.String) }),
])
export type SidecarEvent = typeof SidecarEvent.Type

export const SidecarReply = Schema.Union([
  Schema.Struct({ id: Schema.Int, ok: Schema.Literal(true), value: Schema.Unknown }),
  /** `hint`: the step that repairs it, when the sidecar knows the cause better than its supervisor. */
  Schema.Struct({ id: Schema.Int, ok: Schema.Literal(false), error: Schema.String, hint: Schema.optional(Schema.String) }),
])
export type SidecarReply = typeof SidecarReply.Type

/** What the sidecar's own answers decode to, checked again at the operation contract's boundary. */
export const SidecarSnapshot = Schema.Struct({
  generation: Schema.Int,
  url: Schema.String,
  title: Schema.String,
  nodes: Schema.Array(BrowserNode),
})
export const SidecarConsole = Schema.Array(BrowserConsoleEntry)
export const SidecarNetwork = Schema.Array(BrowserNetworkEntry)
export const SidecarScreenshot = Schema.Struct({ base64: Schema.String })
export const SidecarInspect = Schema.Struct({ version: Schema.String })
