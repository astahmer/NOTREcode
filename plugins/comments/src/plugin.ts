import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { migrate } from '@notrecode/storage'
import { Effect, PubSub } from 'effect'
import { SqlClient } from 'effect/sql'
import { makeComments } from './comments.ts'
import { commentsAdd, commentsEdit, commentsList, commentsResolve, commentsWatch, operations } from './contracts.ts'
import { exposures } from './exposures.ts'
import { makeStore, migrations } from './store.ts'
import { commentBar, messageComments, pageCommands, toolComments } from './ui-metadata.ts'

/**
 * People's comments on a thread's messages (multiplayer M7): discussions in this plugin's SQLite table, never in the
 * thread's messages, so no agent context reads them. Mentions reach the inbox through `./mentions.ts`, the observer of
 * `comments.add` the runtime hands it; the members plugin guards the operations with the thread's `read` and `comment`
 * rights. The Comment button and its popover are one island in the message's meta slot (`./ui/message.ts`); a commenter's
 * Comment bar stands in for the composer (`./ui/bar.ts`).
 */
export const commentsPlugin = () =>
  definePlugin({
    id: 'comments',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'comments', migrations })
      const changes = yield* PubSub.unbounded<string>()

      const comments = makeComments({ store: makeStore(sql), changes })
      return [
        contribute(commentsList).impl({ name: 'sqlite', strength: 'default', run: comments.list }),
        contribute(commentsAdd).impl({ name: 'sqlite', strength: 'default', run: comments.add }),
        contribute(commentsResolve).impl({ name: 'sqlite', strength: 'default', run: comments.resolve }),
        contribute(commentsEdit).impl({ name: 'sqlite', strength: 'default', run: comments.edit }),
        contribute(commentsWatch).impl({ name: 'pubsub', strength: 'default', run: comments.watch }),
        exposures,
        contributeUi({ plugin: 'comments', entries: [messageComments, toolComments, commentBar, ...pageCommands] }),
      ]
    }),
  })
