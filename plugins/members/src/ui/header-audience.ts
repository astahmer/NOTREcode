import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { HeaderAudience } from './audience-badge.ts'

/** The thread header's audience chip: "Backend · via project rule", "Private" or "Organization" (multiplayer D74). */
export default { component: HeaderAudience, events: IslandEvents } satisfies IslandModule
