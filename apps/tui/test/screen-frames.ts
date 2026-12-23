import { Effect, Ref, Schedule } from 'effect'
import { darkTheme } from '../src/app/theme.ts'
import { view } from '../src/app/view.ts'
import { maskFrameText } from '@notrecode/cli-plugin/tui'
import { Canvas } from '../src/render/screen.ts'
import { foldMachine, type Seen } from './harness.ts'

/**
 * The frame drawn again with a temp root written `<scratch>`. The root's length depends on TMPDIR, so it is folded in the
 * model, before layout, where it can no longer move a wrap or a truncation: the snapshot is the same text on every machine.
 */
export const atScratch = (seen: Seen, root: string): string => {
  const fold = (text: string) => text.replaceAll(root, '<scratch>')
  const overlay = seen.model.overlay
  const redraw = (model: Seen['model']) => maskFrameText(Canvas.toPlainText(view(foldMachine(model) ?? model, darkTheme).screen))
  if (overlay._tag === 'OpResult') return redraw({ ...seen.model, overlay: { ...overlay, text: fold(overlay.text) } })
  if (overlay._tag === 'Screen')
    return redraw({ ...seen.model, overlay: { ...overlay, rows: overlay.rows.map(row => ({ ...row, label: fold(row.label), detail: fold(row.detail) })) } })
  return seen.text
}

/** Just what a wait needs: the newest frame the TUI drew. */
interface Frames {
  readonly latest: Effect.Effect<Seen | null>
}

const attempts = 400
const poll = Schedule.spaced('25 millis')

/**
 * The frame a snapshot may record: the screen's own reads landed. A screen opens before the composer's reads answer, and
 * the drafts' suggestions block or the context box either exists or not — a frame taken between the two puts every pane
 * on a different row, which is how one machine recorded a frame another could not match. No clock is waited on: each
 * read's own answer sets the flag this predicate reads.
 */
const readsLanded = (model: Seen['model']): boolean => model.suggestionsLoaded && model.cardsRead

/** Waits for a frame whose screen reads landed, so a snapshot of it is the same on every machine. */
export const settledFrame = (frames: Frames, predicate: (seen: Seen) => boolean, what: string): Effect.Effect<Seen> =>
  frameMatching(frames, seen => predicate(seen) && readsLanded(seen.model), what)

/**
 * Waits for a frame matching `predicate` by reading the newest one, and dies with the last frame drawn after ten seconds.
 * `frames.until` subscribes to the frame ref instead, and a subscription that cannot be interrupted never times out: a
 * failing wait then hangs until the test's own timeout, without the frame that would explain it.
 */
export const frameMatching = (frames: Frames, predicate: (seen: Seen) => boolean, what: string): Effect.Effect<Seen> =>
  Effect.gen(function* () {
    const seen = yield* frames.latest.pipe(Effect.repeat({ schedule: poll, until: latest => latest !== null && predicate(latest), times: attempts }))
    if (seen !== null && predicate(seen)) return seen
    return yield* Effect.die(new Error(`no frame showing ${what} after ${(attempts * 25) / 1000} s; last frame:\n${seen?.text ?? '(none)'}`))
  })

/**
 * Waits until the operations the TUI really called number at least `count`, and dies naming the last one it saw: an action
 * whose reload draws the same frame (a list that did not change) still proves its kernel call this way.
 */
export const callsUntil = <A>(calls: Ref.Ref<ReadonlyArray<A>>, count: number, what: string): Effect.Effect<ReadonlyArray<A>> =>
  Effect.gen(function* () {
    const all = yield* Ref.get(calls).pipe(Effect.repeat({ schedule: poll, until: seen => seen.length >= count, times: attempts }))
    if (all.length >= count) return all
    return yield* Effect.die(new Error(`no ${what} after ${(attempts * 25) / 1000} s; the calls were:\n${all.map(call => JSON.stringify(call)).join('\n')}`))
  })
