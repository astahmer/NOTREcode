import { Option, Schema } from 'effect'
import type { UrlPatch } from './page-url.ts'
import { SettingsOrigin } from './settings-origin.ts'

/**
 * The Settings view's part of the page's address bar: `settings` (the shown section), `settingsIn` (All / NOTREcode /
 * Plugins), `configQ` (the settings search) and `configOnly` (only what differs from the defaults). The page keeps the URL
 * and its history (`apps/web/src/web/url-state.ts`) and names this view at boot, the `page-url` shape: a plugin's
 * Settings view reads and writes the same parameters without importing a page type, and a section's own `p.<plugin>.*`
 * parameters ride along through `patch`. Outside a page, and before the shell names one, reading gives the defaults and
 * writing does nothing.
 */

/** A Settings section: a shell tab (`general`, `plugins`), a plugin's page (`plugin:webmcp.settings`) or a plugin's settings form (`config:budgets`). */
const SettingsSection = Schema.String.check(
  Schema.isPattern(/^(?:[a-z][a-z0-9-]{0,31}|(?:plugin|config):[a-z0-9][a-z0-9.-]{0,63})$/u, {
    message: 'a Settings section is a tab name such as `general`, `plugin:plugins` or `plugin:webmcp.settings`',
  }),
)

/** The page's Settings parameters, as the address bar spells their names. */
export const pageSettingsUrlKeys = ['settings', 'settingsIn', 'configQ', 'configOnly'] as const

/** The Settings view's parameters, decoded and with their defaults filled in. */
export interface PageSettingsUrlState {
  readonly settings: string
  readonly settingsIn: SettingsOrigin
  readonly configQ: string
  readonly configOnly: boolean
}

/** The state of a page whose URL names no Settings parameter. */
export const pageSettingsUrlDefaults: PageSettingsUrlState = {
  settings: '',
  settingsIn: 'all',
  configQ: '',
  configOnly: false,
}

const raw = (search: URLSearchParams, name: string): string => search.get(name) ?? ''

/** Decodes one parameter, falling back to its default: a link with a typo opens the view it is on, never an error. */
const decoded = <A>(schema: Schema.Codec<A, string>, value: string, fallback: A): A =>
  value === '' ? fallback : Option.getOrElse(Schema.decodeUnknownOption(schema)(value), () => fallback)

/** What a search string carries for the Settings view, with every default filled in; tolerant of unknown or bad values. */
export const decodePageSettingsUrl = (search: string): PageSettingsUrlState => {
  const params = new URLSearchParams(search)
  return {
    settings: decoded(SettingsSection, raw(params, 'settings'), pageSettingsUrlDefaults.settings),
    settingsIn: decoded(SettingsOrigin, raw(params, 'settingsIn'), pageSettingsUrlDefaults.settingsIn),
    configQ: raw(params, 'configQ'),
    configOnly: params.get('configOnly') === '1',
  }
}

/** A typed change as the parameter patch the address bar takes: a default removes its parameter, an absent field keeps its value. */
export const encodePageSettingsUrl = (changes: Partial<PageSettingsUrlState>): UrlPatch => {
  const patch: Record<string, string | null> = {}
  if (changes.settings !== undefined) patch['settings'] = changes.settings === '' ? null : changes.settings
  if (changes.settingsIn !== undefined) patch['settingsIn'] = changes.settingsIn === 'all' ? null : changes.settingsIn
  if (changes.configQ !== undefined) patch['configQ'] = changes.configQ === '' ? null : changes.configQ
  if (changes.configOnly !== undefined) patch['configOnly'] = changes.configOnly ? '1' : null
  return patch
}

/** What a plugin's Settings view reads and writes of the page's address bar. */
export interface PageSettingsUrlView {
  /** The Settings parameters as the address bar names them now, defaults filled in. */
  readonly read: () => PageSettingsUrlState
  /** Writes a typed change: a default removes the parameter, an absent field keeps its value. */
  readonly write: (changes: Partial<PageSettingsUrlState>) => void
  /** Writes one raw parameter patch (a section's own URL state and the page's fields). */
  readonly patch: (changes: UrlPatch) => void
}

const empty: PageSettingsUrlView = {
  read: () => pageSettingsUrlDefaults,
  write: () => undefined,
  patch: () => undefined,
}

let view: PageSettingsUrlView = empty

/** The page's Settings parameters as a plugin's view reads them; before the shell names one, defaults and no writes. */
export const pageSettingsUrl = {
  of: (): PageSettingsUrlView => view,
  /** Names the view, answering what puts the previous one back: a page teardown runs it. */
  provide: (next: PageSettingsUrlView): (() => void) => {
    // oxlint-disable-next-line antislop/no-passthrough-variable -- the view this provider replaced, kept so its release puts it back
    const previous = view
    view = next
    return () => {
      view = previous
    }
  },
  /**
   * Back to no page, answering what puts the page's view back: a file that asserts the defaults takes this and runs it
   * when it is done, so the next file in the worker still reads the page it found.
   */
  reset: (): (() => void) => {
    // oxlint-disable-next-line antislop/no-passthrough-variable -- the view this baseline replaced, kept so its release puts it back
    const previous = view
    view = empty
    return () => {
      view = previous
    }
  },
}
