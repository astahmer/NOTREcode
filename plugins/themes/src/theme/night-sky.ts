import { defineThemeDecoration } from '@maocode/web-plugin/theme-decoration'

/**
 * Dracula's night sky behind the conversation, ported from dshfiles `plugin-ui/src/theme/dracula.ts` (MIT): a fixed star
 * field over the spec's background gradient, a violet moon top right, and two star layers twinkling out of phase. Only
 * `opacity` animates, so nothing repaints per frame; at rest the two layers hold at full brightness.
 */

/** A star: x and y inside its tile (px), radius (px), alpha. Prime tile sizes keep the repeats from lining up. */
type Star = readonly [x: number, y: number, r: number, a: number]
type StarTile = readonly [tile: number, stars: ReadonlyArray<Star>]

const staticStars: ReadonlyArray<StarTile> = [
  [
    173,
    [
      [23, 41, 0.8, 0.55],
      [131, 117, 0.7, 0.45],
      [88, 152, 0.6, 0.4],
    ],
  ],
  [
    251,
    [
      [61, 199, 0.9, 0.6],
      [202, 37, 0.7, 0.5],
    ],
  ],
  [
    337,
    [
      [289, 263, 1, 0.7],
      [117, 83, 0.8, 0.5],
    ],
  ],
]
const twinkleA: ReadonlyArray<StarTile> = [
  [
    199,
    [
      [47, 67, 1.1, 0.95],
      [163, 151, 0.9, 0.8],
    ],
  ],
  [
    313,
    [
      [241, 29, 1.3, 1],
      [97, 233, 1, 0.85],
    ],
  ],
]
const twinkleB: ReadonlyArray<StarTile> = [
  [
    227,
    [
      [181, 97, 1.1, 0.9],
      [29, 191, 0.9, 0.8],
    ],
  ],
  [
    379,
    [
      [331, 307, 1.4, 1],
      [149, 41, 1, 0.85],
    ],
  ],
]

/** Star glow: the foreground with hints of Dracula's cyan and pink. */
const tints = ['248 248 242', '214 240 255', '255 226 244'] as const

const stars = (tiles: ReadonlyArray<StarTile>) =>
  tiles.flatMap(([tile, list], layer) =>
    list.map(([x, y, r, a], index) => {
      const tint = tints[(layer + index) % tints.length] ?? tints[0]
      return {
        image: `radial-gradient(circle at ${x}px ${y}px, rgb(${tint} / ${a}) 0, rgb(${tint} / ${a}) ${r}px, rgb(${tint} / 0) ${(r * 2.4).toFixed(1)}px)`,
        size: `${tile}px ${tile}px`,
      }
    }),
  )

const moon = [
  'radial-gradient(circle at calc(100% - 136px) 178px, rgb(255 255 255 / 0.35) 0, rgb(255 255 255 / 0) 9px)',
  'radial-gradient(circle at calc(100% - 158px) 198px, rgb(98 74 158 / 0.45) 0, rgb(98 74 158 / 0.45) 6px, rgb(98 74 158 / 0) 8px)',
  'radial-gradient(circle at calc(100% - 132px) 206px, rgb(98 74 158 / 0.35) 0, rgb(98 74 158 / 0.35) 4px, rgb(98 74 158 / 0) 6px)',
  'radial-gradient(circle at calc(100% - 168px) 172px, rgb(98 74 158 / 0.3) 0, rgb(98 74 158 / 0.3) 3px, rgb(98 74 158 / 0) 5px)',
  'radial-gradient(circle at calc(100% - 150px) 190px, #e4d2ff 0, #c9a6ff 24px, #bd93f9 38px, rgb(189 147 249 / 0) 39.5px)',
  'radial-gradient(circle at calc(100% - 150px) 190px, rgb(189 147 249 / 0.28) 36px, rgb(189 147 249 / 0.1) 70px, rgb(189 147 249 / 0) 150px)',
]
const sky = 'linear-gradient(180deg, #21222c 0%, #282a36 70%)'

const layer = (parts: ReadonlyArray<{ readonly image: string; readonly size: string; readonly repeat: string }>) => {
  const element = document.createElement('div')
  Object.assign(element.style, {
    position: 'absolute',
    inset: '0',
    backgroundImage: parts.map(part => part.image).join(', '),
    backgroundSize: parts.map(part => part.size).join(', '),
    backgroundRepeat: parts.map(part => part.repeat).join(', '),
  })
  return element
}

const twinkle = (element: HTMLElement, duration: number, delay: number) => {
  const animation = element.animate([{ opacity: 0.15 }, { opacity: 1 }], {
    duration,
    delay,
    easing: 'ease-in-out',
    iterations: Number.POSITIVE_INFINITY,
    direction: 'alternate',
  })
  // Taking the sky down cancels the twinkle, which rejects `finished`; browsers mark that rejection handled, happy-dom does not.
  animation.finished.catch(() => undefined)
  return animation
}

export default defineThemeDecoration(({ host, moving }) => {
  const base = layer([
    ...moon.map(image => ({ image, size: 'auto', repeat: 'no-repeat' })),
    ...stars(staticStars).map(star => ({ ...star, repeat: 'repeat' })),
    { image: sky, size: 'auto', repeat: 'no-repeat' },
  ])
  const [b, a] = [layer(stars(twinkleB).map(star => ({ ...star, repeat: 'repeat' }))), layer(stars(twinkleA).map(star => ({ ...star, repeat: 'repeat' })))]
  host.append(base, b, a)
  const animations = moving ? [twinkle(b, 5300, -2100), twinkle(a, 3700, 0)] : []
  return () => {
    for (const animation of animations) {
      // Cancelling rejects `finished` with an AbortError. The spec marks that promise handled; happy-dom does not, and
      // the unhandled rejection failed every unit run that hides a moving theme.
      animation.finished.catch(() => undefined)
      animation.cancel()
    }
    base.remove()
    b.remove()
    a.remove()
  }
})
