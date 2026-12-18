import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { RowAudience } from './audience-badge.ts'

/** A thread row's "via project rule", drawn only when a project rule shared the thread (multiplayer D74). */
export default { component: RowAudience, events: IslandEvents } satisfies IslandModule
