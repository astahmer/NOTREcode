import { FleetLinks } from '@notrecode/paired-servers/fleet-link'
import { fleetLink } from '@notrecode/web-plugin/fleet-link'

/**
 * The page half of `@notrecode/web-plugin/fleet-link`: the web-app plugin's own module, named once at boot for a plugin's
 * panel. The panel moves into `plugins/threads`, and `web-app → threads` is a workspace edge, so the panel cannot import
 * this module; the page can, and hands its three reads and its paired-server catalog down as the page's view.
 */
export const provideFleetLink = (): void => {
  fleetLink.provide({ links: FleetLinks, catalog: FleetLinks.catalog })
}
