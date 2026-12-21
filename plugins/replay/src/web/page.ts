import { BrowserHost } from '@effect/ui/html'
import { Effect, Schema } from 'effect'
import { css } from '@notrecode/design/css'
import { Recording } from '@notrecode/threads/web/thread-view-part'
import { timelineChannels } from '@notrecode/threads/web/timeline-facts'
import { threadReplay } from './player.ts'
import { provideRecordedReads } from './recorded-reads.ts'
import { ReplayPage, replayPanel } from './replay-page.ts'
import { webReplayOperations } from './scene.ts'

/**
 * The replay page: a `.notrereplay` opened in the real timeline, with the controls an offline player needs and a banner
 * that says so (`replay-page.ts`). The archive is read once — from `?replay=<url>` or the file picker — then folded into
 * one waypoint per recorded input, so play, step and seek are pure Model changes over the waypoints the fold produced. No
 * code here reaches a kernel: `player.ts` serves every answer from the archive, and the page never builds a transport.
 */

const styles = {
  loader: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    maxWidth: '32rem',
    marginInline: 'auto',
    paddingBlockStart: '3rem',
    paddingInline: 2,
    color: 'fg',
  }),
  loaderTitle: css.class({ fontSize: 'lg', fontWeight: 600, margin: 0 }),
  loaderNote: css.class({ color: 'fg-muted', fontSize: 'sm', margin: 0 }),
  error: css.class({ color: 'danger', fontSize: 'sm' }),
}

/** The page's own variables: the loaded archive's waypoints and the controls over them. */
export interface ReplayPageOptions {
  readonly container: HTMLElement
  /** `globalThis.location.search`: `?replay=<url>` loads a served file instead of asking for one. */
  readonly search: string
}

/**
 * Why a page cannot open what a person gave it: the served URL that did not answer, the file that could not be read, or
 * the archive that does not decode. `reason` is what happened, `hint` the next step, and both are safe to draw.
 */
class ReplayOpenFailure extends Schema.TaggedError<ReplayOpenFailure>()('ReplayOpenFailure', {
  reason: Schema.String,
  hint: Schema.String,
}) {}

/**
 * The archive a served URL holds: the answer's body, or the failure the page draws. A server that answers anything but a
 * recording fails the read here rather than throwing out of the fetch, so the reason is the same one a thrown failure
 * would have produced and the caller sees it in the typed channel.
 */
const readServed = Effect.fn('replay read served')(function* (url: string) {
  const response = yield* Effect.tryPromise({
    try: () => fetch(url, { cache: 'no-store' }),
    catch: error =>
      new ReplayOpenFailure({
        reason: `${url} could not be read: ${error instanceof Error ? error.message : String(error)}`,
        hint: 'Serve the file from this page’s own origin, or open it with the file picker.',
      }),
  })
  if (!response.ok)
    return yield* new ReplayOpenFailure({
      reason: `${url} could not be read: the server answered ${String(response.status)}`,
      hint: 'Serve the file from this page’s own origin, or open it with the file picker.',
    })
  return yield* Effect.tryPromise({
    try: () => response.text(),
    catch: error =>
      new ReplayOpenFailure({
        reason: `${url} could not be read: ${error instanceof Error ? error.message : String(error)}`,
        hint: 'Serve the file from this page’s own origin, or open it with the file picker.',
      }),
  })
})

/**
 * The file picker a person without `?replay=` uses: one input, and the archive read once it is chosen. A file the browser
 * refuses to hand over is not this page's failure: it says so under the input and stays, because the next pick is the fix.
 */
const pickFile = (container: HTMLElement) =>
  Effect.tryPromise({
    try: signal =>
      new Promise<{ readonly name: string; readonly archive: string }>(resolve => {
        const page = document.createElement('div')
        page.id = 'replay-loader'
        page.className = styles.loader
        const title = document.createElement('h1')
        title.className = styles.loaderTitle
        title.textContent = 'Open a replay'
        const note = document.createElement('p')
        note.className = styles.loaderNote
        note.textContent = 'A .notrereplay recorded with `notre replay record`, or one attached to a bug report.'
        const input = document.createElement('input')
        input.id = 'replay-file'
        input.type = 'file'
        input.accept = '.notrereplay'
        /** Why the picked file could not be read, under the input: the retryable failure, where `fail` is the terminal page. */
        const showReadFailure = (file: File) => {
          const existing = page.querySelector('#replay-file-error')
          const error = existing ?? document.createElement('p')
          error.id = 'replay-file-error'
          error.setAttribute('role', 'alert')
          if (existing === null) {
            error.className = styles.error
            page.append(error)
          }
          error.textContent = `${file.name} could not be read. Choose another .notrereplay file.`
          // A cleared input is the same input again: a file that failed never blocks the one after it.
          input.value = ''
          input.focus()
        }
        const onChange = () => {
          const file = input.files?.[0]
          // No file is a cancelled dialog or a cleared input, not a failure to report.
          if (file === undefined) return
          file
            .text()
            .then(archive => resolve({ name: file.name, archive }))
            .catch(() => showReadFailure(file))
        }
        input.addEventListener('change', onChange)
        // Interrupting the page takes the listener with it: the input outlives the effect that made it otherwise.
        signal.addEventListener('abort', () => input.removeEventListener('change', onChange))
        page.append(title, note, input)
        container.replaceChildren(page)
      }),
    catch: error =>
      new ReplayOpenFailure({
        reason: error instanceof Error ? error.message : String(error),
        hint: 'Choose a `.notrereplay` file: one recorded with `notre replay record`, or the one a bug report attached.',
      }),
  })

/** What reading a recording can fail with, so the page names its reason without a cast. */
type ReadingFailure = Effect.Error<ReturnType<typeof threadReplay>>

/**
 * Why a `.notrereplay` does not decode, in the words its own error carries. These are `Schema.TaggedError`s with no
 * `message` field, so `error.message` is the empty string: the fields are the reason, and a page that printed nothing
 * would leave a person with a title and no next step.
 */
const reasonOf = (failure: ReadingFailure): ReplayOpenFailure => {
  if (failure._tag === 'ReplayMalformed') return new ReplayOpenFailure({ reason: `line ${failure.line}: ${failure.reason}`, hint: failure.hint })
  if (failure._tag === 'ReplayUnsupported') return new ReplayOpenFailure({ reason: `${failure.field} ${failure.value}`, hint: failure.hint })
  return new ReplayOpenFailure({ reason: `${failure.path}: expected ${failure.expected}, got ${failure.actual}`, hint: failure.hint })
}

/**
 * One waypoint per recorded input, plus the boundary after the last record: what the seek bar spans. They come from one
 * fold, because a record's dispatch can generate messages recorded after it (a submit starts a run whose call and items
 * follow): folding to a single record's seq would cut that dispatch short and the fold would stop on the missing
 * witness. Seeking is then a pure Model change — the waypoints are already computed, and no effect is reversed.
 */
const waypointsOf = Effect.fn('waypoints of')(function* (archive: string) {
  const replay = yield* threadReplay({ archive, operations: webReplayOperations }).pipe(Effect.mapError(reasonOf))
  const full = yield* Effect.scoped(replay.run()).pipe(Effect.mapError(reasonOf))

  const waypoints = [
    ...full.markers.map(marker => ({ seq: marker.seq, tag: marker.tag, model: marker.model })),
    { seq: Number.MAX_SAFE_INTEGER, tag: 'end', model: full.model },
  ]
  return { full, waypoints }
})

const fail = (container: HTMLElement, failure: ReplayOpenFailure) => {
  const page = document.createElement('div')
  page.id = 'replay-loader'
  page.className = styles.loader
  const title = document.createElement('h1')
  title.className = styles.loaderTitle
  title.textContent = 'This replay cannot be opened'
  const error = document.createElement('p')
  error.id = 'replay-error'
  error.className = styles.error
  error.textContent = `${failure.reason}. ${failure.hint}`
  page.append(title, error)
  container.replaceChildren(page)
}

/** Mounts the player once the archive is in hand; a file that does not decode renders the reason, never a blank page. */
export const mountReplayPage = Effect.fn('mount replay page')(function* (options: ReplayPageOptions) {
  // `?replay` alone asks for a file; `?replay=<url>` reads the one named. An empty value is the bare form, not a URL
  // to fetch, because that is what a person gets when they type the flag themselves.
  const requested = new URLSearchParams(options.search).get('replay')
  const loaded = yield* (
    requested === null || requested === '' ? pickFile(options.container) : readServed(requested).pipe(Effect.map(archive => ({ name: requested, archive })))
  ).pipe(Effect.match({ onSuccess: value => value, onFailure: error => error }))
  if (loaded instanceof ReplayOpenFailure) {
    fail(options.container, loaded)
    return
  }
  provideRecordedReads()
  const prepared = yield* waypointsOf(loaded.archive).pipe(Effect.match({ onSuccess: value => value, onFailure: error => error }))
  if (prepared instanceof ReplayOpenFailure) {
    fail(options.container, prepared)
    return
  }
  const waypoints = prepared.waypoints.map(waypoint => ({ seq: waypoint.seq, tag: waypoint.tag, facts: Recording.timeline(waypoint.model) }))
  const first = waypoints[0]
  if (first !== undefined) timelineChannels.of(replayPanel).publish(first.facts)
  document.title = 'Replay · NOTREcode'
  const player = Effect.scoped(
    Effect.gen(function* () {
      yield* BrowserHost.mountEffect(ReplayPage, { name: loaded.name, archive: loaded.archive, waypoints }, options.container, { head: false })
      yield* Effect.never
    }),
  )
  // SAFETY: the timeline's plugin slots are lazy plugin components typed with `any` requirements; this page loads no plugin,
  // so it draws no slot and needs no service.
  yield* Effect.forkDetach(player as Effect.Effect<never>)
})
