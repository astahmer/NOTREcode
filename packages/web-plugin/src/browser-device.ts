const deviceKey = 'notrecode.device'

/**
 * This browser profile's device id: minted once, kept in `localStorage`. Layouts are saved per device, and a guest's
 * sign-in sends it so a guest removed from a link is refused there from the same browser (multiplayer D87).
 */
const idOf = (storage: Storage): string => {
  const known = storage.getItem(deviceKey)
  if (known !== null && /^[A-Za-z0-9._-]{1,128}$/.test(known)) return known
  // getRandomValues, not randomUUID: a phone opening the app over plain HTTP on the LAN is not a secure context.
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(12))
  const minted = `web-${Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')}`
  storage.setItem(deviceKey, minted)
  return minted
}

/** This browser's id, as `docklayout.*` and the sign-in read it; `''` where the page has no storage. */
const current = (): string => {
  try {
    return idOf(globalThis.localStorage)
  } catch {
    return ''
  }
}

export class BrowserDevice {
  static readonly idOf = idOf
  static readonly current = current
}
