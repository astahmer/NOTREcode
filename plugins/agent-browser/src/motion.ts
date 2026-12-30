/** How long after a person's last act, or its last movement, a page counts as still again. */
export const CALM = 500
/** This many pictures within `CALM` are a page at rest: a caret blinks twice a second, a field answers a key with one or two. */
const FEW = 4

/**
 * Whether a page is busy: a person acts on it, or it moves by itself, told by how many pictures come. While it is, what
 * counts is how soon a picture comes; once it is still, how good it is.
 */
export const makeMotion = () => {
  let recent: ReadonlyArray<number> = []
  let until = -Infinity

  return {
    /** A picture came. */
    came: (now: number) => {
      recent = [...recent.filter(at => now - at < CALM), now]
      if (recent.length > FEW) until = now + CALM
    },
    /** A person clicked, typed or turned the wheel. */
    acted: (now: number) => {
      until = now + CALM
    },
    /** How long the page stays busy when nothing more happens; 0 when it is still. */
    left: (now: number) => Math.max(0, until - now),
  }
}
