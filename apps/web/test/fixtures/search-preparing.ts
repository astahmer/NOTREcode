import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { threadsSearch } from '@notrecode/threads/contracts'
import { Effect } from 'effect'

/**
 * Scratch fixture for the search list's quiet line: a fresh test server has its search index before a page can ask, so a
 * search for `attic` answers here as one does while the index is still being filled (`search-words.test.ts` proves when
 * the real server says it, and when it stops).
 */
export default definePlugin({
  id: 'search-preparing',
  version: '1.0.0',
  setup: Effect.succeed([
    contribute(threadsSearch).finalize({
      name: 'still-preparing',
      map: (output, input) =>
        Effect.succeed(input.query === 'attic' ? { ...output, note: 'Still preparing search; older messages may take a moment' } : output),
    }),
  ]),
})
