/** Shortcuts a view names in its own words, as the reader's keyboard prints them. */
export class ShortcutKeys {
  /** Whether this keyboard prints ⌘ where every other one prints Ctrl. */
  static readonly apple = (): boolean => /mac|iphone|ipad/iu.test(`${globalThis.navigator?.platform ?? ''} ${globalThis.navigator?.userAgent ?? ''}`)

  /** Send now in the composer; on an empty one, the whole queue. */
  static readonly sendNow = (apple = ShortcutKeys.apple()): string => (apple ? '⌘ Enter' : 'Ctrl Enter')
}
