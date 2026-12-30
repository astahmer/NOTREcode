/**
 * Acts that are given to a page one after the other, up to `most` before the first is answered. A page answers a turn of
 * the wheel two frames later: waiting for each would take it in steps of 50 ms. One that is slower than that holds the
 * next ones back, so they add up here instead of going on after the hand has stopped.
 */
export const makeOnTheWay = (most: number) => {
  const going = new Set<Promise<void>>()

  return {
    /** Comes back once the act was given, not once it was answered. One that fails met a page that is gone. */
    give: async (act: () => Promise<void>) => {
      while (going.size >= most) await Promise.race(going)
      const given = act()
        .catch(() => undefined)
        .finally(() => going.delete(given))
      going.add(given)
    },
    /** Once each one that was given is answered. */
    answered: async () => {
      await Promise.all(going)
    },
  }
}
