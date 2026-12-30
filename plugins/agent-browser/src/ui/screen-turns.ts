/**
 * One picture for each time the screen draws. Two that come within one of its frames would cost one of them: the second
 * waits for the next frame, and only a newer one takes its place. A picture that comes alone is shown at once.
 */
export const makeTurns = <A>({
  show,
  drop,
  onNextFrame,
}: {
  readonly show: (picture: A) => void
  /** One that is never shown, because a newer one came or the page is gone. */
  readonly drop: (picture: A) => void
  readonly onNextFrame: (then: () => void) => void
}) => {
  let isTaken = false
  /** One at most. */
  const waiting: Array<A> = []

  const take = (picture: A) => {
    isTaken = true
    onNextFrame(() => {
      isTaken = false
      for (const next of waiting.splice(0)) take(next)
    })
    show(picture)
  }
  const clear = () => {
    for (const each of waiting.splice(0)) drop(each)
  }

  return {
    add: (picture: A) => {
      if (!isTaken) return take(picture)
      clear()
      waiting.push(picture)
    },
    clear,
  }
}
