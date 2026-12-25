import type { ShownAnnotation } from './local-drafts.ts'

/** A pin's height: two pins whose lines are nearer than this would cover each other. */
const pinSize = 20

interface FirstLine {
  readonly id: string
  readonly top: number
  readonly bottom: number
}

const centre = (line: FirstLine) => (line.top + line.bottom) / 2

/**
 * The drafts that share a margin pin: those whose passages start on one line, or so near that their pins would cover each
 * other. Each group sits at its first line; its drafts keep the order they came in, which is the order of their numbers.
 */
const group = (lines: ReadonlyArray<FirstLine>) => {
  const groups: Array<{ readonly top: number; readonly bottom: number; readonly ids: Array<string> }> = []
  for (const line of lines.toSorted((left, right) => centre(left) - centre(right))) {
    const last = groups.at(-1)
    if (last !== undefined && centre(line) - (last.top + last.bottom) / 2 < pinSize) last.ids.push(line.id)
    else groups.push({ top: line.top, bottom: line.bottom, ids: [line.id] })
  }
  const order = new Map(lines.map((line, index) => [line.id, index]))
  return groups.map(({ top, bottom, ids }) => ({ top, bottom, ids: ids.toSorted((left, right) => (order.get(left) ?? 0) - (order.get(right) ?? 0)) }))
}

/** The numbers a pin holds, short enough for a margin: "3", "1–3", "1,4", or the first and how many more, "1+2". */
const label = (numbers: ReadonlyArray<number>) => {
  const first = numbers[0] ?? 0
  const last = numbers.at(-1) ?? first
  if (numbers.length <= 1) return String(first)
  if (last - first === numbers.length - 1) return `${String(first)}–${String(last)}`
  return numbers.length === 2 ? `${String(first)},${String(last)}` : `${String(first)}+${String(numbers.length - 1)}`
}

/** What a group of drafts is called aloud: "Annotation 1", "Annotations 1 and 2", "Annotations 1, 3 and 4". */
const named = (numbers: ReadonlyArray<number>) =>
  numbers.length <= 1 ? `Annotation ${String(numbers[0] ?? '')}` : `Annotations ${numbers.slice(0, -1).join(', ')} and ${String(numbers.at(-1))}`

/** The state a pin shows for its drafts: the one that needs the person first. */
const stateOf = (annotations: ReadonlyArray<ShownAnnotation>) =>
  (['failed', 'saving'] as const).find(state => annotations.some(annotation => annotation.state === state)) ?? 'saved'

/** Where the drafts' margin pins go and what each one says. */
export class Pins {
  static readonly size = pinSize
  static readonly group = group
  static readonly label = label
  static readonly named = named
  static readonly stateOf = stateOf
}
