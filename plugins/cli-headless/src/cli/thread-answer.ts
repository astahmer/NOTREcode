import type { Message } from '@notrecode/threads/contracts'
import type { ReadPage } from '@notrecode/threads/message-pages'
import { Effect } from 'effect'

/**
 * What an external agent answered in this turn: the text parts of the messages it posted to the thread since the turn
 * started (`author.kind` agent, so the prompt and the run's journal stay out). `runs.watch` carries its lifecycle, and
 * agent-runtimes posts each CLI answer as a message, so the stream alone is empty for these runs. Read from the thread's
 * end: a turn's messages are its newest, and the oldest page of a long thread holds none of them.
 */
export const answerFromThread = <E, R>(read: ReadPage<Message, E, R>, threadId: string, since: number) =>
  read({ thread: threadId, order: 'desc', limit: 500 }).pipe(
    Effect.map(page =>
      page.messages
        .toReversed()
        .filter(message => message.author.kind === 'agent' && message.at >= since)
        .flatMap(message => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])))
        .join('\n')
        .trim(),
    ),
    Effect.orElseSucceed(() => ''),
  )
