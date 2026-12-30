import type { CDPSession, Page } from 'playwright-core'
import { makePace } from './pace.ts'

/** One picture of a page, as Chromium drew it. The sizes are the page's own, in CSS pixels. */
interface Captured {
  readonly jpeg: Buffer
  readonly width: number
  readonly height: number
}

/** The most pictures Chromium may have sent, or be making, that this side has not taken yet. */
const MOST = 10
/** One picture that waits is one too many here, 17 ms each: the way to the viewer comes on top, and has more of its own. */
const WAIT = { queued: 20, idle: 8 }
/** Between two pictures of a page that moves: more than the first and Chromium left one out, more than the second and the page stood still. */
const GAP = { full: 20, still: 100 }

/**
 * Whether this Chrome lets the reader say how many pictures may be on their way. One that knows the setting refuses half a
 * picture; an older one ignores it, starts, and has a small number of its own.
 */
const isCounted = async (session: CDPSession) => {
  const isIgnored = await session.send('Page.startScreencast', { format: 'jpeg', maxFramesInFlight: 1.5 }).then(
    () => true,
    () => false,
  )
  if (isIgnored) await session.send('Page.stopScreencast')

  return !isIgnored
}

/**
 * The pictures of `page` as they change, until `stop`. Not Playwright's own `page.screencast`: it always lets ten be on
 * their way, and a Chromium that makes them slower than the page moves then shows it 200 ms late. Here a slow one, or a
 * thin link to it, gets as many as keep it busy and none that wait in line.
 */
export const openCapture = async (
  page: Page,
  {
    width,
    height,
    quality,
    onPicture,
  }: { readonly width: number; readonly height: number; readonly quality: number; readonly onPicture: (picture: Captured) => void },
) => {
  const session = await page.context().newCDPSession(page)
  const pace = makePace({ most: MOST, wait: WAIT })
  let count = 0
  let before = 0
  /** Pictures that came and were not acknowledged: each takes the room of one that could be on its way. */
  let kept = 0
  let isPaced = false
  session.on('Page.screencastFrame', ({ data, metadata, sessionId }) => {
    // Two clocks, of which only the differences count.
    const now = performance.now()
    const sentAt = metadata.timestamp === undefined ? now : metadata.timestamp * 1000
    const gap = sentAt - before
    before = sentAt
    count += 1
    pace.came({ number: count, sentAt, shownAt: now, held: gap > GAP.full && gap < GAP.still, letters: data.length })
    kept += 1
    for (; kept > (isPaced ? MOST - pace.size() : 0); kept -= 1) session.send('Page.screencastFrameAck', { sessionId }).catch(() => undefined)
    onPicture({ jpeg: Buffer.from(data, 'base64'), width: Math.round(metadata.deviceWidth), height: Math.round(metadata.deviceHeight) })
  })
  const stop = async () => {
    await session.send('Page.stopScreencast').catch(() => undefined)
    // Not waited for: a page that hangs answers it only once it goes on, and another tab is to be shown meanwhile.
    void session.detach().catch(() => undefined)
  }
  try {
    isPaced = await isCounted(session)
    // An older Chrome may have sent one in between, which was acknowledged like any other.
    await session.send('Page.startScreencast', { format: 'jpeg', quality, maxWidth: width, maxHeight: height, maxFramesInFlight: MOST })
  } catch (error) {
    await stop()
    throw error
  }

  return { stop }
}

/**
 * About 1 MB is asked of a browser to see how fast it comes. From one beside this process it takes 30 ms on a busy machine:
 * up to `near` it is near, from `far` on there is no doubt that it is not.
 */
const PROBE = { bytes: 65_536, times: 6, turns: 3, near: 60, far: 240 }

/**
 * Whether pictures nearly without loss, 1 MB each, come from this browser as fast as a page moves. Its address does not
 * say: a tunnel to a Chrome on another machine ends at 127.0.0.1 too.
 */
export const isNear = async (page: Page) => {
  // By chance and far apart, so that no link makes it smaller on the way; made first, so that only the way is measured.
  const text = await page.evaluateHandle(({ bytes, times }) => ({ all: crypto.getRandomValues(new Uint8Array(bytes)).join('').repeat(times) }), PROBE)
  let took = Infinity
  // Again while it is in doubt: the first one can meet a browser that is still starting.
  for (let turn = 0; turn < PROBE.turns && took > PROBE.near && (turn === 0 || took < PROBE.far); turn += 1) {
    const from = performance.now()
    await text.evaluate(({ all }) => all)
    took = performance.now() - from
  }
  await text.dispose()

  return took <= PROBE.near
}
