import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { HeaderAudience } from './audience-badge.ts'

/** The thread header's audience chip: "Backend · via project rule" when a rule shared the thread (multiplayer D74). */
export default { component: HeaderAudience, events: IslandEvents } satisfies IslandModule
