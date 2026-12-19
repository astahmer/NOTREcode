import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { codeSpan } from '@notrecode/web-plugin/markdown-blocks'
import { refCardChip } from '@notrecode/web-plugin/ref-card-chip'
import { Effect, Schema } from 'effect'
import { workstreamAsksGet } from '../contracts.ts'
import { AskState } from '../markdown.ts'
import { workPanel } from '../ui-metadata.ts'

/**
 * An ask a message names (`ask:nvcqa71p`, `ask00003`, a plan line's `^nvcqa71p`): its state's mark and its title.
 * The hover card holds the id, the owner's words, the state, the commits on trunk and the threads on it; a click opens
 * Workstreams on the ask. A slot item of `markdown.inline:ask`, `markdown.inline:id` and `markdown.inline:code`; an id
 * `workstream.asks.get` finds no ask for stays what it was, text or code.
 */

const Found = Schema.Struct({
  title: Schema.String,
  state: AskState,
  landed: Schema.Int,
  commits: Schema.Int,
  threads: Schema.Int,
  where: Schema.String,
})
type Found = typeof Found.Type

/** The file holding the ask and its line, without the folders: captured asks live under the data directory's long path. */
export const askLine = (input: { readonly path: string; readonly line: number }) => `${input.path.split('/').at(-1) ?? input.path}:${input.line}`

export const Message = UiSchema.TaggedEnum({
  /** The id the timeline handed over, and whether it was written as code. */
  Params: { askId: Schema.String, code: Schema.Boolean },
  Resolved: { found: Found },
  Missing: {},
  Clicked: {},
  RequestedOpen: {},
  RequestedClose: {},
})

export class ReadParams extends Command.Service<ReadParams>()('ask-chip/ReadParams', { args: {}, success: Message }) {
  static readonly layer = this.toLayer(
    Effect.map(IslandParams, params => () => Effect.succeed(Message.Params({ askId: params['value'] ?? '', code: params['scheme'] === 'code' }))),
  )
}

/** The ask behind the id (`workstream.asks.get`); any refusal reads as "no such ask". */
export class Resolve extends Command.Service<Resolve>()('ask-chip/Resolve', { args: { askId: Schema.String }, success: Message }) {
  static readonly layer = this.toLayer(
    Effect.map(
      KernelClient,
      client =>
        ({ askId }) =>
          client.invoke(workstreamAsksGet, { id: askId }).pipe(
            Effect.match({
              onSuccess: ask =>
                Message.Resolved({
                  found: {
                    title: ask.title,
                    state: ask.state,
                    landed: ask.commits.filter(commit => commit.onTrunk).length,
                    commits: ask.commits.length,
                    threads: ask.threads.length,
                    where: askLine({ path: ask.path, line: ask.line }),
                  },
                }),
              onFailure: () => Message.Missing(),
            }),
          ),
    ),
  )
}

const styles = {
  open: css.class({ color: 'fg-muted' }),
  moving: css.class({ color: 'accent' }),
  done: css.class({ color: 'success-ink' }),
  declined: css.class({ color: 'fg-subtle' }),
}

/** The Questions list's ask stages, as one glyph each: hollow while nobody acted, half while it moves, full once landed. */
const marks = {
  open: { glyph: '○', tone: styles.open, word: 'open' },
  answered: { glyph: '◐', tone: styles.moving, word: 'answered' },
  decided: { glyph: '◐', tone: styles.moving, word: 'decided' },
  built: { glyph: '◑', tone: styles.moving, word: 'built' },
  landed: { glyph: '●', tone: styles.done, word: 'landed' },
  'closed-by-owner': { glyph: '✓', tone: styles.done, word: 'closed' },
  declined: { glyph: '✕', tone: styles.declined, word: 'declined' },
} satisfies Record<AskState, { readonly glyph: string; readonly tone: string; readonly word: string }>

const Model = Schema.Struct({ askId: Schema.String, code: Schema.Boolean, found: Schema.NullOr(Found), open: Schema.Boolean })

const Def = Html.component({ name: 'AskChip', model: Model, message: Message, events: IslandEvents })

export const AskChipNoDeps = Def.make({
  init: $ => $.set({ askId: '', code: false, found: null, open: false }).run(ReadParams.make()),
  update: {
    Params: ($, { askId, code }) => (askId === '' ? $ : $.evolve({ askId, code }).run(Resolve.make({ askId }))),
    Resolved: ($, { found }) => $.evolve({ found }),
    // An ask already drawn keeps its chip when a later read fails: only a first read that finds nothing leaves the text.
    Missing: $ => $,
    Clicked: $ => $.evolve({ open: false }).emit(IslandEvents.OpenPanel({ kind: workPanel.id, params: { item: $.model.askId } })),
    RequestedOpen: $ => $.evolve({ open: true }).run(Resolve.make({ askId: $.model.askId })),
    RequestedClose: $ => $.evolve({ open: false }),
  },
  view: (h, model) => {
    const found = model.found
    if (found === null) return model.code ? h.code.class(codeSpan).children(model.askId) : h.span.children(model.askId)
    const mark = marks[found.state]
    return refCardChip(h, {
      key: 'ask-card',
      open: model.open,
      attr: 'data-ask-chip',
      id: model.askId,
      label: found.title,
      state: found.state,
      glyph: mark.glyph,
      glyphClass: mark.tone,
      ariaLabel: `Ask ${model.askId}, ${mark.word}: ${found.title}. Open in Workstreams`,
      title: found.title,
      facts: [
        { label: 'State', value: mark.word },
        ...(found.commits === 0 ? [] : [{ label: 'Commits', value: `${found.landed} of ${found.commits} on trunk` }]),
        ...(found.threads === 0 ? [] : [{ label: 'Threads', value: String(found.threads) }]),
        { label: 'Line', value: found.where },
      ],
      clicked: Message.Clicked(),
      requestedOpen: Message.RequestedOpen(),
      requestedClose: Message.RequestedClose(),
    })
  },
})

/** The chip on Effect UI: its reads take this instance's id (`local`), never a sibling chip's. */
export const AskChip = AskChipNoDeps.pipe(Component.provide([ReadParams.layer, Resolve.layer], { local: true }))

export default { component: AskChip, events: IslandEvents } satisfies IslandModule
