import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { linkNodes } from '@notrecode/web-plugin/link-nodes'
import { Effect, Match, Schema } from 'effect'
import { type BodyLine, type ToolBody, toolBodyOf } from './tool-body-data.ts'

/**
 * What an opened file or shell tool row shows in the timeline (`timeline.tool.body:<tool>`): a read's lines with their
 * numbers, an edit or a patch as a diff, a write's new content, a command with its output and exit, a search's matches
 * by file. The page passes the call (`tool`, `input`, `output`, `isError`) as the slot's params; nothing is fetched.
 */

const ToolBodyModel = Schema.Struct({ tool: Schema.String, input: Schema.String, output: Schema.String, isError: Schema.Boolean })

const ToolBodyMessage = UiSchema.TaggedEnum({ Read: { tool: Schema.String, input: Schema.String, output: Schema.String, isError: Schema.Boolean } })

/** The call the slot was drawn with. */
class ReadCall extends Command.Service<ReadCall>()('tool-body/ReadCall', { args: {}, success: ToolBodyMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams

      return () =>
        Effect.succeed(
          ToolBodyMessage.Read({
            tool: params['tool'] ?? '',
            input: params['input'] ?? '',
            output: params['output'] ?? '',
            isError: params['isError'] === 'true',
          }),
        )
    }),
  )
}

const styles = {
  body: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0 }),
  code: css.class({
    maxHeight: '320px',
    margin: 0,
    paddingBlock: 1,
    overflow: 'auto',
    borderRadius: 'md',
    backgroundColor: 'bg-code',
    fontFamily: 'mono',
    fontSize: 'xs',
    lineHeight: 'tight',
  }),
  line: css.class({
    display: 'grid',
    gridTemplateColumns: '4ch minmax(0, 1fr)',
    columnGap: 1,
    paddingInline: 1.25,
    '&[data-tone="added"]': { color: 'success-ink' },
    '&[data-tone="removed"]': { color: 'danger-ink' },
    '&[data-tone="muted"]': { color: 'fg-subtle' },
  }),
  gutter: css.class({ color: 'fg-subtle', textAlign: 'right', userSelect: 'none' }),
  lineText: css.class({ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }),
  pre: css.class({ margin: 0, paddingInline: 1.25, whiteSpace: 'pre-wrap', wordBreak: 'break-word', '&[data-tone="failed"]': { color: 'danger-ink' } }),
  note: css.class({ margin: 0, color: 'fg-subtle', fontSize: 'xs' }),
}

const ToolBodyDef = Html.component({ name: 'ToolBody', model: ToolBodyModel, message: ToolBodyMessage, events: IslandEvents })

const linesView = ToolBodyDef.fragment((h, lines: ReadonlyArray<BodyLine>) =>
  h.div
    .class(styles.code)
    .attr('data-tool-body-lines', '')
    .children(
      ...lines.map(line =>
        h.div
          .class(styles.line)
          .attr('data-tone', line.tone)
          .children(
            h.span
              .class(styles.gutter)
              .attr('aria-hidden', line.gutter === '+' || line.gutter === '-' ? 'true' : undefined)
              .children(line.gutter),
            h.span.class(styles.lineText).children(...linkNodes(h, line.text)),
          ),
      ),
    ),
)

const bodyView = ToolBodyDef.fragment((h, body: ToolBody) =>
  Match.valueTags(body, {
    Lines: lines => [linesView(h, lines.lines), ...(lines.note === '' ? [] : [h.p.class(styles.note).children(lines.note)])],
    Output: output => [
      h.div
        .class(styles.code)
        .attr('data-tool-body-output', '')
        .children(
          h.pre
            .class(styles.pre)
            .attr('data-tone', 'muted')
            .children(...linkNodes(h, `$ ${output.command}`)),
          ...(output.stdout === '' ? [] : [h.pre.class(styles.pre).children(...linkNodes(h, output.stdout.replace(/\n$/u, '')))]),
          ...(output.stderr === ''
            ? []
            : [
                h.pre
                  .class(styles.pre)
                  .attr('data-tone', 'failed')
                  .children(...linkNodes(h, output.stderr.replace(/\n$/u, ''))),
              ]),
        ),
      h.p.class(styles.note).children(output.exit),
    ],
    Text: text => [
      h.div.class(styles.code).children(
        h.pre
          .class(styles.pre)
          .attr('data-tone', text.failed ? 'failed' : undefined)
          .children(...linkNodes(h, text.text)),
      ),
    ],
  }),
)

const ToolBodyNoDeps = ToolBodyDef.make({
  init: $ => $.set({ tool: '', input: '', output: '', isError: false }).run(ReadCall.make()),
  update: { Read: ($, call) => $.set(call) },
  view: (h, model) =>
    h.div
      .class(styles.body)
      .attr('data-tool-body', model.tool)
      .children(...(model.tool === '' ? [] : bodyView(h, toolBodyOf(model)))),
})

// Per instance: each opened row reads its own call (a shared layer would read the first row's params for all).
const ToolCallBody = ToolBodyNoDeps.pipe(Component.provide([ReadCall.layer], { local: true }))

export default { component: ToolCallBody, events: IslandEvents } satisfies IslandModule
