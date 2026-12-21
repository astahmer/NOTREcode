import type { ViewerLocation } from './contracts.ts'
import { encodeSource } from './source-param.ts'

/** The plugin id the page namespaces the viewer's link parameters under (`p.code-viewer.<name>`). */
export const viewerPlugin = 'code-viewer'

/** The viewer's panel kind, as layouts and `?view=` name it. */
export const viewerPanelKind = 'viewer'

/**
 * The page link that opens a viewer on `location`, relative to the server's address: `/?view=viewer` and the island's
 * link parameters (`IslandModule.urlParams`), so a person opens it from any channel that only prints text.
 */
export const viewerLink = (location: ViewerLocation): string => {
  const search = new URLSearchParams({ view: viewerPanelKind })
  const put = (name: string, value: string | number | undefined) => {
    if (value !== undefined) search.set(`p.${viewerPlugin}.${name}`, String(value))
  }
  put('source', encodeSource(location.source))
  put('path', location.path)
  put('side', location.side)
  put('line', location.line)
  return `/?${search.toString()}`
}
