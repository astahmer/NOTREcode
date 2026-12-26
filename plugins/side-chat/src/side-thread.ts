import type { SideThreads } from '@notrecode/web-plugin/side-thread'
import { sideChatActs } from './side-thread/acts.ts'
import { SideChatBar } from './ui/side-thread-bar.ts'

/** A thread's side chats, shown beside it by the page (`@notrecode/web-plugin/side-thread`). */
export default { ...sideChatActs, Bar: SideChatBar } satisfies SideThreads
