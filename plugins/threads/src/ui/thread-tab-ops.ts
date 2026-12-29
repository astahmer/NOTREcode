import type { KernelClient } from '@notrecode/web-plugin/client'
import { threadsRename, threadsUnarchive } from '../contracts.ts'
import { generateThreadTitle, titleOutcomeToast } from './title-generation.ts'
import { DoneCheck } from './done-check.ts'

/**
 * The kernel calls and title generation a thread tab's menu runs (`thread-tab-acts.ts`): one module the page's shell
 * imports from the plugin's public surface, keeping the operation contracts and the shared title busy channel here.
 */
export class ThreadTabOps {
  static readonly rename = (client: KernelClient['Service'], input: typeof threadsRename.input.Type) => client.invoke(threadsRename, input)
  /** Asks first when Done would leave work running; the lists show the mark at once. False when the person said no. */
  static readonly mark = (client: KernelClient['Service'], input: { readonly thread: string; readonly mark: string }) =>
    DoneCheck.mark(client, [input.thread], input.mark)
  static readonly unarchive = (client: KernelClient['Service'], input: typeof threadsUnarchive.input.Type) => client.invoke(threadsUnarchive, input)
  static readonly generateTitle = (client: KernelClient['Service'], threadId: string) => generateThreadTitle({ client, threadId })
  static readonly titleOutcomeToast = titleOutcomeToast
}
