/** How many pictures may travel to somebody who said nothing yet. */
export const firstPictures = 4
/** How many pictures may be on their way at once. */
const WINDOW = { start: firstPictures, least: 2, most: 24 }
/**
 * How much longer than the quickest one a picture may be on its way. More than `queued` and it waited in line somewhere: one
 * less from now on. Below `idle` the link has room for one more.
 */
const WAIT = { queued: 50, idle: 20 }
/** The quickest way is measured anew when no picture came near it for this long: either pictures wait in line all the time, or the link became slower. */
const STALE = 10_000
/** Pictures it is measured over: the first ones still come out of the line. */
const MEASURED = 4

/** One picture that came. */
interface Came {
  readonly number: number
  /** By the server's clock, which may be off from this one: only how much longer one took than another counts. */
  readonly sentAt: number
  readonly shownAt: number
  /** The server kept a picture back before this one, for want of room: there should be room for one more. */
  readonly held: boolean
  readonly letters: number
}

/**
 * How many pictures may be on their way to one viewer. Beside the server a few are enough for all of them; a far viewer
 * gets as many as their link carries, and always the newest: pictures that wait in line on the way show the page as it was.
 */
export const makePace = ({ most = WINDOW.most, wait = WAIT }: { readonly most?: number; readonly wait?: typeof WAIT } = {}) => {
  let size = WINDOW.start
  /** The quickest way of pictures of about one size (a power of two): a large one takes longer on a slow link without any line. */
  let shortest = new Map<number, number>()
  /** When a picture last came about as quickly as the quickest one. */
  let nearAt = 0
  /** While the quickest way is measured few pictures come; `back` is the size to return to. */
  let measuring: { readonly back: number; readonly left: number } | undefined
  /** Only a picture sent after the last change took effect says what it did. */
  let settledFrom = 0
  let last = 0

  const change = (to: number, number: number) => {
    settledFrom = number + Math.max(size, to)
    size = to
  }

  return {
    size: () => size,
    came: ({ number, sentAt, shownAt, held, letters }: Came) => {
      // The server counts from the start again after the connection was lost.
      if (number <= last) settledFrom = 0
      last = number
      if (number < settledFrom) return
      const trip = shownAt - sentAt
      const kind = Math.round(Math.log2(letters))
      // A larger one that was quicker says that this one waited too: a video's pictures come in every size.
      const quickest = Math.min(trip, ...[...shortest].filter(([each]) => each >= kind).map(([, quick]) => quick))
      shortest.set(kind, quickest)
      if (measuring !== undefined) {
        measuring = { ...measuring, left: measuring.left - 1 }
        if (measuring.left > 0) return
        nearAt = shownAt
        change(measuring.back, number)
        measuring = undefined
        return
      }
      const queued = trip - quickest
      if (queued < wait.idle) nearAt = shownAt
      else if (shownAt - nearAt > STALE) {
        measuring = { back: size, left: MEASURED }
        shortest = new Map()
        change(WINDOW.least, number)
        return
      }
      if (queued > wait.queued && size > WINDOW.least) change(size - 1, number)
      else if (queued < wait.idle && held && size < most) change(size + 1, number)
    },
  }
}
