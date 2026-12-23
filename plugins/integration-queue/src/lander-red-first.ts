/**
 * The files a unit gate runs first: the ones most likely to be red for this change, by the changed files' own paths and
 * by which test files went red in earlier gates (each kept gate folder's `changed.files` and `tests.failing`). It is an
 * order, never a selection: every file still runs, and a file with no score keeps today's place, the longest first.
 */

/** One earlier gate: what it changed and the test files its triage read as failing. */
interface Gate {
  readonly changed: ReadonlyArray<string>
  readonly red: ReadonlyArray<string>
}

/** A gate with this many red files met a broken host or tree, not a regression: it says nothing about its paths. */
const brokenGate = 15

/** `plugins/x/src/a.ts` → itself, `plugins/x/src` and `plugins/x`: the places a test can share with it. */
const placesOf = (file: string) => {
  const parts = file.split('/')

  return [file, ...parts.slice(2).map((_, index) => parts.slice(0, index + 2).join('/'))]
}

const stemOf = (file: string) => (file.split('/').at(-1) ?? file).split('.')[0] ?? file

const add = (counts: Map<string, number>, key: string) => counts.set(key, (counts.get(key) ?? 0) + 1)

const scorer = (input: { readonly changed: ReadonlyArray<string>; readonly history: ReadonlyArray<Gate> }) => {
  const changed = new Set(input.changed)
  const places = new Set(input.changed.flatMap(placesOf))
  const stems = new Set(input.changed.map(stemOf))
  const ever = new Map<string, number>()
  const together = new Map<string, number>()
  for (const gate of input.history) {
    const red = new Set(gate.red)
    if (red.size >= brokenGate) continue
    const shared = gate.changed.filter(file => changed.has(file)).length
    for (const file of red) {
      add(ever, file)
      if (shared > 0) together.set(file, (together.get(file) ?? 0) + shared)
    }
  }

  return (file: string) =>
    (changed.has(file) ? 3 : 0) +
    (placesOf(file).some(place => places.has(place)) ? 1 : 0) +
    (stems.has(stemOf(file)) ? 2 : 0) +
    Math.min(3, Math.log1p(ever.get(file) ?? 0)) +
    Math.min(3, 1.5 * Math.log1p(together.get(file) ?? 0))
}

/** The `count` best-scored files, a long one ranked lower: score over the square root of its recorded seconds. */
const head = (input: {
  readonly files: ReadonlyArray<string>
  readonly changed: ReadonlyArray<string>
  readonly history: ReadonlyArray<Gate>
  /** Recorded milliseconds per test file. */
  readonly durations: ReadonlyMap<string, number>
  readonly count: number
}): ReadonlyArray<string> => {
  const score = scorer(input)

  return input.files
    .map(file => ({ file, score: score(file), rank: score(file) / Math.sqrt((input.durations.get(file) ?? 1000) / 1000 + 0.3) }))
    .filter(entry => entry.score > 0)
    .toSorted((a, b) => b.rank - a.rank || a.file.localeCompare(b.file))
    .slice(0, input.count)
    .map(entry => entry.file)
}

/** Every file that was a new red in one of these gates, a broken gate left out. */
const before = (gates: ReadonlyArray<ReadonlyArray<string>>): ReadonlyArray<string> =>
  [...new Set(gates.map(red => new Set(red)).flatMap(red => (red.size >= brokenGate ? [] : [...red])))].toSorted()

export const LanderRedFirst = { before, head }
