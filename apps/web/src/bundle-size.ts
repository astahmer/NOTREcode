import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import { Console, Effect } from 'effect'
import { type BuiltChunk, type BuiltFile, buildWeb } from './build.ts'

/**
 * Gzip budgets for what a phone downloads before the page runs (README, "Bundle budgets"); a view that needs more is a
 * lazy child, not a raised number. To raise one: measure with `node apps/web/src/bundle-size.ts`, try lazy loading and
 * trimming first, then raise with the measured before/after numbers and the reason in the change description.
 */
// Entry 87 800 → 88 700, initial 396 800 → 397 850 on 2026-12-17 for the phone's bottom bar (`shell/phone-nav.ts`), its
// round New button, the More sheet that draws the status items and the layout's views as cards grouped by job, a long
// press that opens a row's own menu (research/mobile-nav-2026-12-15.md), the touch tooltip's Copy → Copied, the gestures'
// wiring and the phone's approval answers side by side: the PR raised both by 900 / 1 050 B gz on its base.
// Entry 89 000 → 89 300, initial 414 500 → 415 300 on 2026-12-18 (bundle-budget test on emi): main measured entry
// 88 874, initial 414 885 B gz (already over its initial budget there); one icon per view on a rail, the Thread titles,
// the rail's own scroller, reload-on-update, the prose path refs and the status item card take it to 89 242 and 415 251.
// All run at boot.
// Entry 89 500 → 90 700, initial 416 200 → 418 400 on 2026-12-18 (bundle-budget test on this host): main (4ae00826b)
// measures entry 89 765, initial 416 952 B gz (already over its own budget there). The project bubbles' shell side takes
// it to 90 618 and 418 301 (+853 / +1 349): the layout's project scope and bubble list (`SetProjectScope`, `SetProjects`),
// the rail's head and second column (`railHead`, `railBeside`, `offRail`), a right click's menu at the pointer, the
// phone's lead region, the page attributes the shell writes for the bubbles and a kind opening on the chosen project
// (VP21). Each lives in the shell's eager update, view or subscriptions, not in a lazy child; the bubbles' own `ring`
// tones already moved out of the shared tint table into the lazy bubblify island (−45 B).
// Initial 418 400 → 418 900 on 2026-12-19 (bundle-budget test on this host): vp/integrate before the More sheet's two
// behaviours measured initial 418 751 (the phone top bar's gutter, VP22, was already over by 351); `page.menu.close` and
// the sheet's scroll reset (VP23, `shell-actions.ts`, `shell-update.ts`) take it to 418 807 (+56), entry 90 624 → 90 688.
// Entry 90 700 → 90 800 on 2026-12-19 (bundle-budget test on this host): the new-thread page opening on the chosen project
// (VP24: the shell's thread kind declares `project: 'opens'`, the layout skips a kind with its instance filled, and New
// thread on the page already open restarts it on the project) takes entry 90 688 → 90 780 (+92), initial 418 890; all of it
// runs at boot in the shell's eager update and the layout.
// Entry 90 800 → 92 400, initial 418 900 → 422 000 on 2026-12-19 (bundle-budget test on this Linux host, after the rebase
// onto origin/main 358ac890a): main alone measures entry 91 282, initial 420 237 B gz (already over its own 89 500 budget);
// with the bubbles' shell side the rebased branch measures entry 92 340, initial 421 785 (+1 058 / +1 548 over main).
export const webBudgets = { entryGzipBytes: 92_400, initialGzipBytes: 422_000 } as const

/** The gzip size a server sends, with the platform's `CompressionStream` (browsers and Node alike). */
const gzipBytes = (text: string) =>
  Effect.promise(() => new Response(new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer()).pipe(
    Effect.map(buffer => buffer.byteLength),
  )

export interface ChunkSize {
  readonly fileName: string
  readonly bytes: number
  readonly gzipBytes: number
  readonly isEntry: boolean
  readonly isDynamicEntry: boolean
  /** Loaded with the page: the entry or a chunk it imports statically. */
  readonly initial: boolean
  readonly modules: BuiltChunk['modules']
}

/** The entry chunks and everything they import statically: what the browser fetches before the first render. */
const initialChunks = (chunks: ReadonlyArray<BuiltChunk>): ReadonlySet<string> => {
  const byName = new Map(chunks.map(chunk => [chunk.fileName, chunk]))
  const seen = new Set<string>()
  const visit = (name: string): void => {
    if (seen.has(name)) return
    seen.add(name)
    for (const imported of byName.get(name)?.imports ?? []) visit(imported)
  }
  for (const chunk of chunks) if (chunk.isEntry) visit(chunk.fileName)
  return seen
}

/** Sizes every chunk of an in-memory web build, raw and gzipped. */
export const measureBuild = Effect.fn('web bundle measure')(function* (files: ReadonlyArray<BuiltFile>) {
  const built = files.filter((file): file is BuiltChunk => file.kind === 'chunk')
  const initial = initialChunks(built)
  const chunks = yield* Effect.forEach(built, chunk =>
    gzipBytes(chunk.text).pipe(
      Effect.map((gzip): ChunkSize => ({
        fileName: chunk.fileName,
        bytes: chunk.text.length,
        gzipBytes: gzip,
        isEntry: chunk.isEntry,
        isDynamicEntry: chunk.isDynamicEntry,
        initial: initial.has(chunk.fileName),
        modules: chunk.modules,
      })),
    ),
  )

  const sum = (selected: ReadonlyArray<ChunkSize>) => selected.reduce((total, chunk) => total + chunk.gzipBytes, 0)
  return {
    chunks,
    entryGzipBytes: sum(chunks.filter(chunk => chunk.isEntry)),
    initialGzipBytes: sum(chunks.filter(chunk => chunk.initial)),
    totalGzipBytes: sum(chunks),
  }
})

const packageOf = (id: string) =>
  /node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?((?:@[^/]+\/)?[^/]+)/u.exec(id)?.[1] ?? /(?:apps|packages|plugins)\/[^/]+/u.exec(id)?.[0] ?? id

const report = (measured: Effect.Success<ReturnType<typeof measureBuild>>) => {
  const kind = (chunk: ChunkSize) => {
    if (chunk.isEntry) return 'entry'
    if (chunk.initial) return 'initial'
    if (chunk.isDynamicEntry) return 'lazy'
    return 'shared'
  }
  const rows = measured.chunks
    .toSorted((left, right) => right.gzipBytes - left.gzipBytes)
    .map(chunk => `${kind(chunk).padEnd(8)}${String(chunk.bytes).padStart(9)} B ${String(chunk.gzipBytes).padStart(8)} B gz  ${chunk.fileName}`)
  const byPackage = new Map<string, number>()
  const modules = measured.chunks.flatMap(chunk => chunk.modules.map(module => ({ ...module, initial: chunk.initial })))
  for (const module of modules.filter(entry => entry.initial))
    byPackage.set(packageOf(module.id), (byPackage.get(packageOf(module.id)) ?? 0) + module.renderedBytes)
  const largest = modules.toSorted((left, right) => right.renderedBytes - left.renderedBytes).slice(0, 25)
  return [
    ...rows,
    `entry ${measured.entryGzipBytes} B gz (budget ${webBudgets.entryGzipBytes}) · initial ${measured.initialGzipBytes} B gz (budget ${webBudgets.initialGzipBytes}) · all ${measured.totalGzipBytes} B gz`,
    '',
    'Initial chunks by package (rendered bytes, before minification):',
    ...[...byPackage]
      .toSorted((left, right) => right[1] - left[1])
      .slice(0, 20)
      .map(([name, bytes]) => `${String(bytes).padStart(9)}  ${name}`),
    '',
    'Largest modules (rendered bytes, before minification):',
    ...largest.map(
      module =>
        `${String(module.renderedBytes).padStart(9)}  ${module.initial ? 'initial' : 'lazy   '}  ${module.id.replace(/^.*node_modules\//u, '').replace(/^.*?\/(apps|packages|plugins)\//u, '$1/')}`,
    ),
  ].join('\n')
}

if (import.meta.main)
  buildWeb({ write: false }).pipe(
    Effect.flatMap(measureBuild),
    Effect.flatMap(measured => Console.log(report(measured))),
    NodeRuntime.runMain,
  )
