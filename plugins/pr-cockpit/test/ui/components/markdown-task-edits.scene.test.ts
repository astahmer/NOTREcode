import '../../support/no-network.ts'
import { Html } from '@effect/ui/html'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { setMarkdownTaskChecked } from '../../../src/domain/markdown-task-edits.ts'
import { makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { Markdown, parseMarkdown } from '../../../src/ui/components/markdown.ts'

const target = makePullRequestTarget(7)
const ToggledTask = Schema.TaggedStruct('ToggledTask', { markerOffset: Schema.Finite, checked: Schema.Boolean })

const TaskDocument = (initial: string, interactive = true) =>
  Html.component({
    name: 'TaskDocument',
    model: Schema.Struct({ text: Schema.String }),
    message: ToggledTask,
  }).make({
    init: () => ({ text: initial }),
    update: ($, message) => $.evolve({ text: setMarkdownTaskChecked($.model.text, message.markerOffset, message.checked) }),
    view: (h, model) =>
      h.div.attr('data-task-text', JSON.stringify(model.text)).children(
        Markdown(h, {
          document: parseMarkdown(model.text),
          baseUrl: 'https://github.com/octo-org/octo-repo/pull/7',
          pullRequest: target,
          imageText: { _tag: 'Description' },
          onTaskListChange: interactive ? change => ({ _tag: 'ToggledTask', ...change }) : undefined,
        }),
      ),
  })

const taskCheckbox = HtmlLocator.role('checkbox', { name: 'Toggle task' })
const nthCheckbox = (index: number): Locator.Locator => ({
  description: `Toggle task checkbox ${index + 1}`,
  all: root => Locator.all(root, taskCheckbox).slice(index, index + 1),
})
const textNode = Locator.attr('data-task-text')
const shownText = (text: string) => JSON.stringify(text)

describe('task boxes in Markdown', () => {
  it.effect('ticks and unticks with the mouse and the keyboard, and names each box as T3 Code does', () =>
    Effect.gen(function* () {
      const initial = '- [ ] First\n- [x] Second\n'
      const s = yield* HtmlScene.make(TaskDocument(initial), {})

      s.expect(textNode)
        .toHaveAttribute('data-task-text', shownText(initial))
        .expect(taskCheckbox)
        .toHaveCount(2)
        .expect(nthCheckbox(0))
        .toHaveAccessibleName('Toggle task')
        .expect(nthCheckbox(0))
        .toHaveAttribute('name', 'markdown-task')
        .expect(nthCheckbox(0))
        .toBeChecked(false)
        .expect(nthCheckbox(0))
        .toBeDisabled(false)
        .expect(nthCheckbox(1))
        .toHaveAccessibleName('Toggle task')
        .expect(nthCheckbox(1))
        .toBeChecked(true)
        .expect(nthCheckbox(1))
        .toBeDisabled(false)
      s.click(nthCheckbox(0))
        .expect(textNode)
        .toHaveAttribute('data-task-text', shownText('- [x] First\n- [x] Second\n'))
        .expect(nthCheckbox(0))
        .toBeChecked(true)
        .click(nthCheckbox(0))
        .expect(textNode)
        .toHaveAttribute('data-task-text', shownText(initial))
        .expect(nthCheckbox(0))
        .toBeChecked(false)
        .change(nthCheckbox(1), { checked: false })
        .expect(textNode)
        .toHaveAttribute('data-task-text', shownText('- [ ] First\n- [ ] Second\n'))
        .expect(nthCheckbox(1))
        .toBeChecked(false)
        .change(nthCheckbox(1), { checked: true })
        .expect(textNode)
        .toHaveAttribute('data-task-text', shownText(initial))
        .expect(nthCheckbox(1))
        .toBeChecked(true)
    }),
  )

  it.effect('keeps boxes read-only when no tick handler is given', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TaskDocument('- [x] Done\n- [ ] Todo\n', false), {})
      s.expect(HtmlLocator.role('checkbox'))
        .toHaveCount(2)
        .expect(HtmlLocator.role('checkbox', { name: 'Done' }))
        .toBeChecked(true)
        .expect(HtmlLocator.role('checkbox', { name: 'Done' }))
        .toBeDisabled()
        .expect(HtmlLocator.role('checkbox', { name: 'Done' }))
        .toHaveAccessibleName('Done')
        .expect(HtmlLocator.role('checkbox', { name: 'Not done' }))
        .toBeChecked(false)
        .expect(HtmlLocator.role('checkbox', { name: 'Not done' }))
        .toBeDisabled()
        .expect(HtmlLocator.role('checkbox', { name: 'Not done' }))
        .toHaveAccessibleName('Not done')
        .expect(taskCheckbox)
        .toBeAbsent()
    }),
  )

  it.effect('ignores boxes in fenced or inline code, and edits the right line among nested, ordered, quoted, CRLF and identical ones', () =>
    Effect.gen(function* () {
      const lines = [
        '- [ ] First',
        '  - [X] Nested',
        '1) [ ] Ordered',
        '> - [ ] Quoted',
        '`- [ ] inline`',
        '```md',
        '- [ ] fenced',
        '```',
        '- [ ] Same',
        '- [ ] Same',
      ]
      const textOfLines = (changed: ReadonlyArray<readonly [number, string]>) =>
        lines
          .map((line, index) => changed.find(([at]) => at === index)?.[1] ?? line)
          .join('\r\n')
          .concat('\r\n')
      const initial = textOfLines([])
      const s = yield* HtmlScene.make(TaskDocument(initial), {})

      s.expect(textNode).toHaveAttribute('data-task-text', shownText(initial)).expect(taskCheckbox).toHaveCount(6)
      expect(s.all(Locator.tag('code')).map(node => Locator.textOf(node))).toEqual(expect.arrayContaining(['- [ ] inline', '- [ ] fenced\n']))

      s.expect(nthCheckbox(1)).toBeChecked(true)
      s.click(nthCheckbox(1))
        .expect(textNode)
        .toHaveAttribute('data-task-text', shownText(textOfLines([[1, '  - [ ] Nested']])))
        .expect(nthCheckbox(1))
        .toBeChecked(false)
      s.click(nthCheckbox(2))
        .expect(textNode)
        .toHaveAttribute(
          'data-task-text',
          shownText(
            textOfLines([
              [1, '  - [ ] Nested'],
              [2, '1) [x] Ordered'],
            ]),
          ),
        )
        .expect(nthCheckbox(2))
        .toBeChecked(true)
      s.click(nthCheckbox(3))
        .expect(textNode)
        .toHaveAttribute(
          'data-task-text',
          shownText(
            textOfLines([
              [1, '  - [ ] Nested'],
              [2, '1) [x] Ordered'],
              [3, '> - [x] Quoted'],
            ]),
          ),
        )
        .expect(nthCheckbox(3))
        .toBeChecked(true)
      s.click(nthCheckbox(5))
        .expect(textNode)
        .toHaveAttribute(
          'data-task-text',
          shownText(
            textOfLines([
              [1, '  - [ ] Nested'],
              [2, '1) [x] Ordered'],
              [3, '> - [x] Quoted'],
              [9, '- [x] Same'],
            ]),
          ),
        )
        .expect(nthCheckbox(4))
        .toBeChecked(false)
        .expect(nthCheckbox(5))
        .toBeChecked(true)
    }),
  )
})
