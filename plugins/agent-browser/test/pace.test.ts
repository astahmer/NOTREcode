import { expect, it } from '@effect/vitest'
import { makePace } from '../src/pace.ts'

/**
 * A page that changes every 16 ms, a viewer `travel` ms away from the server and back whose clock is off, and a link that
 * carries one picture in `carry` ms.
 */
const watch = ({ seconds, travel, carry }: { seconds: number; travel: number; carry: (now: number) => number }) => {
  const pace = makePace()
  /** What the viewer said, on its way to the server. */
  let said: ReadonlyArray<{ readonly arrives: number; readonly number: number; readonly size: number }> = []
  let coming: ReadonlyArray<{ readonly number: number; readonly sentAt: number; readonly arrives: number; readonly held: boolean; readonly letters: number }> =
    []
  let [drawn, size, sent, taken, linkFree, onScreen, saidAt] = [0, pace.size(), 0, 0, 0, 0, 0]
  let held = false
  const ages: Array<{ readonly at: number; readonly age: number }> = []
  for (let now = 0; now < seconds * 1000; now += 1) {
    for (const picture of coming.filter(({ arrives }) => arrives <= now)) {
      onScreen = picture.number
      pace.came({ ...picture, sentAt: picture.sentAt - 5000, shownAt: now })
      ages.push({ at: now, age: now - picture.sentAt })
    }
    coming = coming.filter(({ arrives }) => arrives > now)
    // The panel speaks at most every 50 ms.
    if (now - saidAt >= 50) {
      saidAt = now
      said = [...said, { arrives: now + travel / 2, number: onScreen, size: pace.size() }]
    }
    for (const each of said.filter(({ arrives }) => arrives <= now)) [drawn, size] = [each.number, each.size]
    said = said.filter(({ arrives }) => arrives > now)
    const newest = Math.floor(now / 16)
    if (newest <= taken) continue
    if (sent - drawn >= size) {
      held = true
      continue
    }
    taken = newest
    sent += 1
    linkFree = Math.max(linkFree, now) + carry(now)
    coming = [...coming, { number: sent, sentAt: now, arrives: linkFree + travel / 2, held, letters: 150_000 }]
    held = false
  }
  const last = ages.filter(({ at }) => at > (seconds - 5) * 1000)

  return { perSecond: last.length / 5, oldest: Math.max(...last.map(({ age }) => age)) }
}

it('shows a viewer beside the server every picture', () => {
  expect(watch({ seconds: 10, travel: 2, carry: () => 1 }).perSecond).toBeGreaterThan(60)
})

it('lets more pictures travel until a far viewer sees every picture their link carries', () => {
  expect(watch({ seconds: 20, travel: 150, carry: () => 2 }).perSecond).toBeGreaterThan(55)
})

it('keeps pictures from queueing on a slow link, however long it lasts', () => {
  const { perSecond, oldest } = watch({ seconds: 120, travel: 80, carry: () => 50 })
  // The link carries twenty a second, 90 ms after they left; sixteen in line would take 800 ms.
  expect(perSecond).toBeGreaterThan(17)
  expect(oldest).toBeLessThan(250)
})

it('learns that a link became slower instead of holding pictures back for good', () => {
  const { perSecond } = watch({ seconds: 60, travel: 20, carry: now => (now < 20_000 ? 2 : 14) })
  expect(perSecond).toBeGreaterThan(50)
})

it('does not take a large picture for one that waited in line', () => {
  const pace = makePace()
  for (let number = 1; number <= 10; number += 1) pace.came({ number, sentAt: number * 16, shownAt: number * 16 + 5, held: false, letters: 4000 })
  for (let number = 11; number <= 100; number += 1) pace.came({ number, sentAt: number * 16, shownAt: number * 16 + 90, held: false, letters: 200_000 })
  expect(pace.size()).toBe(4)
})

it('a capture beside the browser lets fewer pictures wait than a viewer far away does', () => {
  const sizeAfter = (pace: ReturnType<typeof makePace>) => {
    for (let number = 1; number <= 10; number += 1) pace.came({ number, sentAt: number * 16, shownAt: number * 16 + 5, held: false, letters: 4000 })
    // Each waits 35 ms in line: a far viewer never sees it, a capture on the same machine shows the page late.
    for (let number = 11; number <= 100; number += 1) pace.came({ number, sentAt: number * 16, shownAt: number * 16 + 40, held: false, letters: 4000 })
    return pace.size()
  }

  expect(sizeAfter(makePace({ wait: { queued: 20, idle: 8 } }))).toBeLessThan(sizeAfter(makePace()))
})
