/**
 * Where two options of a mockup differ, from what each page says it draws (`PageBridge`): the counterpart of
 * `picture-diff.ts` for live pages, whose pixels a sandboxed frame does not give away. Pure.
 *
 * The same two rules as there: an outline points at the smallest thing that differs, and where most of the page does, no
 * outline points anywhere, so that is said instead.
 */

export interface PagePart {
  readonly path: string
  readonly sign: string
  /** Its share of the page, 0 to 1. */
  readonly area: number
}

export type PageDiff =
  | { readonly kind: 'same' }
  | { readonly kind: 'most' }
  /** The elements to outline on each side, by path; one that only one side has is outlined there alone. */
  | { readonly kind: 'parts'; readonly mine: ReadonlyArray<string>; readonly other: ReadonlyArray<string> }

/** Past this share of a page, or of its smallest elements, outlines point nowhere (`picture-diff.ts` has the same share). */
const mostOfIt = 0.4
/** A page of a few elements may differ in half of them and still read well outlined. */
const fewMarks = 6

const parentOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('.')))

/** Every path above one of these. */
const above = (paths: Iterable<string>): ReadonlySet<string> => {
  const found = new Set<string>()
  for (const path of paths) for (let at = parentOf(path); at !== '' && !found.has(at); at = parentOf(at)) found.add(at)

  return found
}

const marksOf = (mine: ReadonlyArray<PagePart>, other: ReadonlyArray<PagePart>) => {
  const there = new Map(other.map(part => [part.path, part.sign]))
  const alone = new Set(mine.flatMap(part => (there.has(part.path) ? [] : [part.path])))
  const differs = mine.filter(part => there.get(part.path) !== part.sign)
  const holdsOne = above(differs.map(part => part.path))
  // What only this side has is outlined whole; anything else at the smallest element, since what holds it changed only with it.
  const marks = differs.filter(part => (alone.has(part.path) ? !alone.has(parentOf(part.path)) : !holdsOne.has(part.path)))
  const inner = above(mine.map(part => part.path))
  const smallest = mine.filter(part => !inner.has(part.path))
  const touched = smallest.filter(part => there.get(part.path) !== part.sign)
  const area = marks.reduce((sum, part) => sum + part.area, 0)
  const most = area > mostOfIt || (touched.length > fewMarks && touched.length > smallest.length * mostOfIt)

  return { paths: marks.map(part => part.path), most }
}

export const pageDiff = (mine: ReadonlyArray<PagePart>, other: ReadonlyArray<PagePart>): PageDiff => {
  const here = marksOf(mine, other)
  const there = marksOf(other, mine)
  if (here.paths.length + there.paths.length === 0) return { kind: 'same' }

  return here.most || there.most ? { kind: 'most' } : { kind: 'parts', mine: here.paths, other: there.paths }
}
