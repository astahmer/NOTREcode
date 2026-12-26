import type { Message } from '@notrecode/threads/contracts'

/** The words a side chat carries: what its agent is told, and the note a promoted answer becomes. */
export class SideChatText {
  /** The visible text of a message: every `Text` part, joined. Tool calls and results carry no text. */
  static readonly textOf = (message: Message): string => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join('\n')

  /**
   * What the agent of a side chat is told once. It follows the shared history as a document of its own: the system text
   * stays the main thread's, because the provider's cache is lost with its first changed byte.
   */
  static readonly rules = (input: { readonly mainThread: string; readonly through: number; readonly onlyReads: boolean }): string =>
    [
      '## This is a side chat',
      '',
      `You are in a side chat of thread ${input.mainThread}. The messages up to number ${input.through} are shared with that thread; everything after them belongs to this side chat alone.`,
      '- Answer the questions asked here. The work of the main thread goes on there without you: do not continue it, and do not finish tasks the shared messages leave open.',
      input.onlyReads
        ? '- This side chat only reads. Do not change files and do not start anything that does; when the person wants a change made, say that it belongs in the main thread.'
        : '- Change files only when the person asks for it here, and only what they asked for: the main thread may be working in the same files. Say which files you changed.',
      '- You work in the main thread’s own folder, so its files are as they are now, not as the shared messages show them.',
    ].join('\n')

  /** What goes with each question: the main thread and its files may have moved on since the last one. */
  static readonly reminder = (input: {
    readonly mainThread: string
    readonly through: number
    readonly question: number
    readonly onlyReads: boolean
  }): string =>
    [
      `Side chat, question ${input.question}${input.onlyReads ? ': still only reading' : ''}. The main thread may have gone on since the shared messages.`,
      `Before you say what is true now, read the files again, and read the main thread with messages.list { thread: "${input.mainThread}", cursor: ${input.through} }.`,
    ].join(' ')

  /**
   * The note promoted answers become: their text under a line that says where they came from. One answer reads as that
   * one answer; several are listed in the order given, separated so each stays readable on its own.
   */
  static readonly promotedNote = (input: { readonly sideChatThreadId: string; readonly answers: ReadonlyArray<string> }): string => {
    const answers = input.answers.map(answer => answer.trim())
    if (answers.length === 1) return `From a side chat (${input.sideChatThreadId}):\n\n${answers[0]}`
    return `From a side chat (${input.sideChatThreadId}), ${answers.length} answers:\n\n${answers.join('\n\n---\n\n')}`
  }
}
