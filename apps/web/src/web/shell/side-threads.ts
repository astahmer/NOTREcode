import type { SideThreads } from '@notrecode/web-plugin/side-thread'
import { sideThreadModules } from '../side-threads.gen.ts'

/** The threads a plugin shows beside a thread, loaded with the first use. Only what draws or opens one asks for it. */
export const loadSideThreads = async (): Promise<SideThreads> => {
  const [load] = Object.values(sideThreadModules)
  if (load === undefined) throw new Error('This build has no side chats. Update notrecode, then reload the page.')

  return (await load()).default
}
