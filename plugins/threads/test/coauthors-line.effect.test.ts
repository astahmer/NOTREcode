// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { AuthorName, Item } from '../src/ui/timeline.ts'
import { LaterReserve, MentionCards, Timeline } from '../src/ui/timeline-component.ts'
import { type TimelineFacts, timelineChannels } from '../src/ui/timeline-facts.ts'

/**
 * Multiplayer M41 (D109): a message typed by several people in the thread's shared composer says so on its author line,
 * "Sam · with Lee", and "with Lee" over my own; the faces of the people named follow on hover and always on touch. The
 * names are the text, so a phone and a screen reader read them without a hover. The browser proof is the M41 side run.
 */
const sam: AuthorName = { name: 'Sam', kind: 'human', initials: 'SA', color: 'ink' }
const lee: AuthorName = { name: 'Lee', kind: 'human', initials: 'LE', color: 'green', avatar: 'data:image/png;base64,lee' }

const user = (index: number, over: Partial<Extract<Item, { readonly _tag: 'User' }>>): Item => ({
  _tag: 'User',
  key: `m${String(index)}`,
  messageId: `m${String(index)}`,
  author: undefined,
  authorName: undefined,
  text: `message ${String(index)}`,
  steer: undefined,
  files: [],
  quotes: [],
  at: index,
  ...over,
})

const facts = (items: ReadonlyArray<Item>): TimelineFacts => ({
  scope: '',
  threadId: 't1',
  items,
  earlier: false,
  later: null,
  landing: false,
  jumpedTo: '',
  newestAsked: false,
  opened: 1,
  late: null,
  above: 0,
  below: 0,
  expanded: [],
  thumbs: {},
  unreadable: {},
  files: {},
})

describe('the author line of a co-typed message (M41)', () => {
  it.effect('reads "Sam · with Lee and you" over theirs and "with Lee" over mine, with the faces after the names', () =>
    Effect.gen(function* () {
      timelineChannels.of('t-coauthors').publish(
        facts([
          user(1, {
            author: 'Sam',
            authorName: sam,
            text: 'ship it',
            coauthors: [
              { id: 'lee', name: 'Lee', authorName: lee },
              { id: 'web-dev', name: 'you' },
            ],
          }),
          user(2, { text: 'and the docs', coauthors: [{ id: 'lee', name: 'Lee', authorName: lee }] }),
          user(3, { author: 'Sam', authorName: sam, text: 'thanks' }),
        ]),
      )
      const s = yield* HtmlScene.make(Timeline, { panel: 't-coauthors' })
      s.expectMount(MentionCards({}))
      s.expectMount(LaterReserve({ scroller: 'thread-scroll' }))

      const lineOf = (message: string) => Locator.inside(Locator.attr('data-message-id', message), Locator.attr('data-part', 'author'))
      const inLine = (message: string, part: string) => Locator.inside(lineOf(message), Locator.attr('data-part', part))
      s.expect(lineOf('m1')).toHaveText('SSam· with Lee and youL')
      s.expect(inLine('m1', 'coauthors')).toHaveAttribute('data-tip', 'Typed together with Lee and you')
      // Only a person with a profile has a face: "you" is named, never drawn, and Lee's picture sits over the initial.
      s.expect(inLine('m1', 'coauthor-faces')).toHaveText('L')
      s.expect(inLine('m1', 'author-photo')).toHaveCount(1)
      s.expect(lineOf('m2')).toHaveText('with LeeL')
      s.expect(inLine('m2', 'author-face')).toHaveCount(1)
      s.expect(lineOf('m3')).toHaveText('SSam')
      s.expect(inLine('m3', 'coauthors')).toBeAbsent()
    }),
  )
})
