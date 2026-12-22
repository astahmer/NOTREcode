/**
 * "Safari on iPhone": what a sharer reads next to a guest, from the browser's user agent. A summary only, so the raw
 * string (build numbers, extensions) never reaches a list another person sees. Unknown agents read as "a browser".
 */
const browsers: ReadonlyArray<readonly [RegExp, string]> = [
  [/Edg\//u, 'Edge'],
  [/OPR\/|Opera/u, 'Opera'],
  [/Firefox\/|FxiOS\//u, 'Firefox'],
  [/CriOS\/|Chrome\//u, 'Chrome'],
  [/Safari\//u, 'Safari'],
]

const devices: ReadonlyArray<readonly [RegExp, string]> = [
  [/iPhone/u, 'iPhone'],
  [/iPad/u, 'iPad'],
  [/Android/u, 'Android'],
  [/Macintosh|Mac OS X/u, 'Mac'],
  [/Windows/u, 'Windows'],
  [/CrOS/u, 'ChromeOS'],
  [/Linux/u, 'Linux'],
]

export const deviceOf = (userAgent: string | null | undefined): string | null => {
  if (userAgent === null || userAgent === undefined || userAgent.trim() === '') return null
  const browser = browsers.find(([pattern]) => pattern.test(userAgent))?.[1] ?? 'a browser'
  const device = devices.find(([pattern]) => pattern.test(userAgent))?.[1]
  return device === undefined ? browser : `${browser} on ${device}`
}

/** A phone or tablet by its user agent: what the phone lock covers. An iPad calls itself a Mac; its page says so. */
export const isPhone = (userAgent: string | null | undefined): boolean => /iPhone|iPad|iPod|Android|Mobile/u.test(userAgent ?? '')
