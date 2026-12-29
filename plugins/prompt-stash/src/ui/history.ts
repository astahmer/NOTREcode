import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button, Combobox, Popover } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { compactAge } from '@notrecode/web-plugin/compact-age'
import { classes, truncate } from '@notrecode/web-plugin/design'
import { closeButton } from '@notrecode/web-plugin/dialog-chrome'
import { describeError } from '@notrecode/web-plugin/errors'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { panelIcons, PanelParts } from '@notrecode/web-plugin/panel'
import { Clock, Effect, Option, Schema } from 'effect'
import { PastPrompt, promptsHistory } from '../contracts.ts'
import { HistorySearch } from '../search.ts'
import { promptHistoryPopover } from '../ui-metadata.ts'

/**
 * "Prompt history…" in the composer's ⋯ menu: what the person wrote before, in any thread, hung above the message box
 * (`thread.composer.popover`, as `/mcp-servers`). A search box over a list, newest first: the arrow keys and Enter, or a
 * press, put a prompt in the message box after what is already there, and nothing is sent.
 *
 * `prompts.history` answers the pages, already searched. Each reads a bounded number of threads and can hold few prompts,
 * so the view goes on by itself until it has a screenful, a bounded number of times, and then leaves going on to a button.
 */

/** Prompts one step adds before it stops by itself, and the reads it takes at most for them. */
const promptsPerStep = 30
const readsPerStep = 10
/** The characters of a prompt a row draws at most, and how far into it a match may lie before the row starts near it. */
const drawnCharacters = 240
const matchWithin = 100
/** How long typing rests before a search is asked for. */
const typingRest = '150 millis'

export const HistoryMessage = UiSchema.TaggedEnum({
  GotAnchor: { anchor: Schema.String },
  Typed: { value: Schema.String },
  Read: { prompts: Schema.Array(PastPrompt), next: Schema.NullOr(Schema.String), first: Schema.Boolean, now: Schema.Number },
  Failed: { message: Schema.String },
  ClickedOlder: {},
  ClickedRetry: {},
  Picked: { id: Schema.String },
  /** Escape, a press outside, or the close button. */
  Dismissed: {},
})

/** One page of `prompts.history`; `cursor` null is the newest one. A later search takes the place of one still read. */
export class ReadHistory extends Command.Service<ReadHistory>()('prompt-history-island/ReadHistory', {
  args: { search: Schema.String, cursor: Schema.NullOr(Schema.String) },
  success: HistoryMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return Effect.fnUntraced(function* ({ search, cursor }: { readonly search: string; readonly cursor: string | null }) {
        if (search !== '' && cursor === null) yield* Effect.sleep(typingRest)
        const now = yield* Clock.currentTimeMillis

        return yield* client.invoke(promptsHistory, { ...(search === '' ? {} : { search }), ...(cursor === null ? {} : { cursor }) }).pipe(
          Effect.match({
            onSuccess: page => HistoryMessage.Read({ ...page, first: cursor === null, now }),
            onFailure: error => HistoryMessage.Failed({ message: describeError(error) }),
          }),
        )
      })
    }),
  )
}

/** The composer card the popover hangs above, from the slot's params. */
export class ReadAnchor extends Command.Service<ReadAnchor>()('prompt-history-island/ReadAnchor', { args: {}, success: HistoryMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* Effect.serviceOption(IslandParams)

      return () => Effect.succeed(HistoryMessage.GotAnchor({ anchor: Option.isSome(params) ? (params.value.anchor ?? '') : '' }))
    }),
  )
}

/** What a row draws of a prompt: its start without blank lines, or the part around the first word searched when that lies deep. */
export const excerptOf = (text: string, search: string): string => {
  const drawn = text.replaceAll(/\s*\n\s*/gu, '\n')
  const lower = drawn.toLowerCase()
  const found = HistorySearch.words(search)
    .map(word => lower.indexOf(word))
    .filter(at => at !== -1)
  const at = found.length === 0 ? 0 : Math.min(...found)
  const from = at <= matchWithin ? 0 : drawn.lastIndexOf(' ', at - 20) + 1

  return `${from === 0 ? '' : '…'}${drawn.slice(from, from + drawnCharacters)}`
}

/** Whether focus in a box would raise an on-screen keyboard. */
const touchScreen = (): boolean => globalThis.matchMedia?.('(hover: none)').matches ?? false

const closed = IslandEvents.RunCommand({ command: 'composer.popover', input: { item: '' } })

const styles = {
  layer: css.class({ position: 'fixed', inset: 0, pointerEvents: 'none', phone: { backgroundColor: 'backdrop', pointerEvents: 'auto' } }),
  popup: css.class({
    display: 'flex',
    flexDirection: 'column',
    boxSizing: 'border-box',
    width: 'min(560px, calc(100vw - 24px))',
    maxHeight: 'min(70vh, 32rem, var(--available-height, 32rem))',
    overflow: 'hidden',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    boxShadow: 'popover',
    // A phone's popover is a bottom sheet, as the MCP servers' is: the whole width, over the home bar.
    phone: {
      position: 'fixed',
      right: 0,
      left: 0,
      bottom: 0,
      width: 'auto',
      maxHeight: '85dvh',
      borderBottomWidth: 0,
      borderBottomLeftRadius: 0,
      borderBottomRightRadius: 0,
      $raw: { paddingBottom: 'env(safe-area-inset-bottom)' },
    },
  }),
  frame: css.class({ display: 'flex', flexDirection: 'column', minHeight: 0 }),
  header: css.class({
    display: 'flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingBlock: 0.75,
    paddingLeft: 2,
    paddingRight: 1,
  }),
  title: css.class({ margin: 0, fontSize: 'sm', fontWeight: 'semibold' }),
  searchBox: css.class({
    flex: 'none',
    paddingInline: 1,
    paddingBottom: 1,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
  }),
  search: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    minHeight: '32px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg-muted',
    _focusWithin: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
    phone: { minHeight: '44px' },
  }),
  searchInput: css.class({
    flex: '1 1 auto',
    minWidth: 0,
    borderWidth: 0,
    outline: 'none',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    phone: { minHeight: '44px', fontSize: 'lg' },
  }),
  body: css.class({ flex: '1 1 auto', minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain', padding: 0.5 }),
  row: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.25,
    paddingBlock: 0.75,
    paddingInline: 1.5,
    borderRadius: 'md',
    cursor: 'pointer',
    userSelect: 'none',
    outline: 'none',
    _hover: { backgroundColor: 'bg-hover' },
    // The row Enter takes, darker than the one under the mouse.
    '&[data-highlighted]': { backgroundColor: 'bg-active' },
    phone: { minHeight: '44px', justifyContent: 'center', paddingBlock: 1 },
  }),
  text: css.class({
    display: '-webkit-box',
    overflow: 'hidden',
    fontSize: 'sm',
    whiteSpace: 'pre-line',
    overflowWrap: 'anywhere',
    $raw: { WebkitLineClamp: '2', WebkitBoxOrient: 'vertical' },
  }),
  facts: css.class({ display: 'flex', gap: 1, minWidth: 0, color: 'fg-muted', fontSize: 'xs' }),
  thread: css.class({ minWidth: 0 }),
  age: css.class({ flex: 'none', marginLeft: 'auto', fontVariantNumeric: 'tabular-nums' }),
  more: css.class({ display: 'flex', justifyContent: 'center', padding: 1, color: 'fg-muted', fontSize: 'xs' }),
}

const HistoryModel = Schema.Struct({
  anchor: Schema.String,
  /** What the search box holds; the rows are the server's answer for it. */
  query: Schema.String,
  prompts: Schema.Array(PastPrompt),
  /** Where the next page starts; null when every thread was read. */
  next: Schema.NullOr(Schema.String),
  reading: Schema.Boolean,
  /** The rows this step goes on for, and the reads it made. */
  wanted: Schema.Int,
  reads: Schema.Int,
  error: Schema.String,
  /** When the last page was read: what the ages count from. */
  now: Schema.Number,
})
type HistoryModel = typeof HistoryModel.Type

const HistoryDef = Html.component({ name: 'PromptHistory', model: HistoryModel, message: HistoryMessage, events: IslandEvents })

/** The read a model asks for next: the page after the ones it holds. */
const nextPage = (model: HistoryModel) => ReadHistory.make({ search: model.query.trim(), cursor: model.next })

const olderButton = HistoryDef.fragment((h, model: HistoryModel) =>
  model.reading
    ? h.div.class(styles.more).attr('role', 'status').attr('data-history-reading', '').children('Reading older prompts…')
    : h.div.class(styles.more).children(
        Button(h, { props: { type: 'button' }, onPress: HistoryMessage.ClickedOlder() })
          .attr('data-history-older', '')
          .class(buttonClasses.secondarySm)
          .children('Show older prompts'),
      ),
)

/** What stands in the list's place while it has no row: reading, or why there is none. */
const noRows = HistoryDef.fragment((h, model: HistoryModel) => {
  if (model.reading) return PanelParts.loading(h, { label: 'Reading your prompts', marker: 'data-history-loading' })
  const query = model.query.trim()
  if (query === '' && model.next === null)
    return PanelParts.empty(h, {
      icon: panelIcons.list,
      marker: 'data-history-empty',
      title: 'No prompt yet',
      text: 'What you send in any thread shows here, to use again.',
    })

  return PanelParts.empty(h, {
    icon: panelIcons.search,
    marker: 'data-history-empty',
    title: query === '' ? 'No prompt of yours in the threads read so far' : `No prompt of yours holds “${query}”${model.next === null ? '' : ' so far'}`,
    text: model.next === null ? 'Try fewer words, or part of one.' : 'Older threads are not read yet.',
  })
})

export const PromptHistoryNoDeps = HistoryDef.make({
  init: $ =>
    $.set({
      anchor: '',
      query: '',
      prompts: [],
      next: null,
      reading: true,
      wanted: promptsPerStep,
      reads: 1,
      error: '',
      now: 0,
    }).run(ReadAnchor.make(), ReadHistory.make({ search: '', cursor: null })),
  update: {
    GotAnchor: ($, { anchor }) => $.evolve({ anchor }),
    Typed: ($, { value }) => {
      // The same words with another space around them: the rows stand.
      if (value.trim() === $.model.query.trim()) return $.evolve({ query: value })
      // The rows of the search before go at once: the list highlights its first row by itself, and Enter would take it.
      return $.evolve({ query: value, prompts: [], next: null, reading: true, wanted: promptsPerStep, reads: 1, error: '' }).run(
        ReadHistory.make({ search: value.trim(), cursor: null }),
      )
    },
    Read: ($, { prompts: page, next, first, now }) => {
      const kept = first ? [] : $.model.prompts
      // A page holds each text once; the same text on an earlier page is the newer one.
      const known = new Set(kept.map(prompt => prompt.text))
      const model = {
        ...$.model,
        prompts: [...kept, ...page.filter(prompt => !known.has(prompt.text))],
        next,
        now,
        error: '',
      }
      const goOn = next !== null && model.prompts.length < model.wanted && model.reads < readsPerStep
      return goOn ? $.set({ ...model, reading: true, reads: model.reads + 1 }).run(nextPage(model)) : $.set({ ...model, reading: false })
    },
    Failed: ($, { message }) => $.evolve({ reading: false, error: message }),
    ClickedOlder: $ => {
      if ($.model.reading || $.model.next === null) return $
      return $.evolve({ reading: true, reads: 1, wanted: $.model.prompts.length + promptsPerStep }).run(nextPage($.model))
    },
    // From the newest again: a cursor the server refused would be refused a second time.
    ClickedRetry: $ =>
      $.evolve({ reading: true, reads: 1, wanted: promptsPerStep, error: '' }).run(ReadHistory.make({ search: $.model.query.trim(), cursor: null })),
    Picked: ($, { id }) => {
      const prompt = $.model.prompts.find(candidate => candidate.id === id)
      return prompt === undefined
        ? $
        : $.emit(IslandEvents.RunCommand({ command: 'composer.type', input: { text: prompt.text, append: true, paragraph: true } }), closed)
    },
    Dismissed: $ => $.emit(closed),
  },
  view: (h, model) =>
    Popover(h, {
      key: 'prompt-history-popover',
      props: {
        // Placed against the composer card, so it opens once the slot's params say which.
        open: model.anchor !== '',
        id: 'prompt-history-popover',
        anchor: model.anchor,
        side: 'top',
        align: 'start',
        sideOffset: 8,
        collisionPadding: 8,
        collisionAvoidance: { side: 'none', align: 'shift' },
      },
      onEmit: { RequestedOpen: () => undefined, RequestedClose: () => HistoryMessage.Dismissed(), Settled: () => undefined },
      view: popover =>
        h.div.attr('id', 'prompt-history-layer').children(
          popover.portal(h.dialog)?.children(
            popover.backdrop(h.div.class(styles.layer)),
            popover.positioner(h.div).children(
              popover
                .popup(h.div)
                .attr('id', 'prompt-history')
                .attr('aria-busy', String(model.reading))
                .attr('aria-labelledby', 'prompt-history-title')
                .class(styles.popup)
                .children(
                  Combobox(h, {
                    key: 'prompt-history-list',
                    props: {
                      open: true,
                      inputValue: model.query,
                      items: model.prompts.map(prompt => ({ value: prompt.id, label: excerptOf(prompt.text, model.query) })),
                      value: null,
                      filter: 'none',
                      inline: true,
                      autoHighlight: true,
                      // Rows come and go under a mouse that does not move, and Enter would take the one that landed there.
                      highlightItemOnHover: false,
                      id: 'prompt-history-list',
                    },
                    onEmit: {
                      RequestedOpen: () => undefined,
                      // The search box takes Escape before the popover hears it; a press outside is the popover's.
                      RequestedClose: ({ reason }) => (reason === 'escape-key' ? HistoryMessage.Dismissed() : undefined),
                      Picked: ({ value }) => {
                        const picked = Array.isArray(value) ? value.at(-1) : value
                        return typeof picked === 'string' ? HistoryMessage.Picked({ id: picked }) : undefined
                      },
                      RequestedInputValue: ({ inputValue, reason }) => (reason === 'input-change' ? HistoryMessage.Typed({ value: inputValue }) : undefined),
                      Highlighted: () => undefined,
                      Settled: () => undefined,
                    },
                    view: combobox => {
                      const input = combobox
                        .input(h.input)
                        .attr('id', 'prompt-history-search')
                        .attr('aria-label', 'Search your prompts')
                        .attr('placeholder', 'Search your prompts…')
                        .attr('autocomplete', 'off')
                        .attr('spellcheck', 'false')
                        .attr('maxlength', '512')
                        .class(styles.searchInput)

                      return h.div.class(styles.frame).children(
                        h.div
                          .class(styles.header)
                          .children(
                            h.h2.attr('id', 'prompt-history-title').class(styles.title).children(promptHistoryPopover.title),
                            closeButton(h, { onPress: HistoryMessage.Dismissed(), label: 'Close prompt history' }),
                          ),
                        h.div.class(styles.searchBox).children(
                          h.div.class(styles.search).children(
                            h.span.class(iconMasks.search).attr('aria-hidden', 'true'),
                            // On a phone the list comes first: focus there would raise the keyboard over it.
                            touchScreen() ? input : popover.initialFocus(input),
                          ),
                        ),
                        h.div.class(styles.body).children(
                          combobox.list(h.div.attr('aria-label', 'Your prompts, newest first')).children(
                            ...model.prompts.map(prompt =>
                              combobox
                                .item({ element: h.div, value: prompt.id })
                                .class(styles.row)
                                .attr('data-history-prompt', prompt.id)
                                .children(
                                  h.span.class(styles.text).attr('data-history-text', '').children(excerptOf(prompt.text, model.query)),
                                  h.span
                                    .class(styles.facts)
                                    .children(
                                      h.span.class(classes(styles.thread, truncate)).children(prompt.title),
                                      h.span.class(styles.age).children(compactAge(prompt.at, model.now)),
                                    ),
                                ),
                            ),
                          ),
                          model.prompts.length === 0 && (model.error === '' || model.reading) && noRows(h, model),
                          model.error === '' && model.next !== null && (model.prompts.length > 0 || !model.reading) && olderButton(h, model),
                          model.error !== '' &&
                            PanelParts.failedRead(h, {
                              title: 'Your prompts could not be read',
                              reason: model.error,
                              retry: HistoryMessage.ClickedRetry(),
                            }),
                        ),
                      )
                    },
                  }),
                ),
            ),
          ),
        ),
    }),
})

/** Prompt history on Effect UI: its reads go through the page's own connection. */
export const PromptHistory = PromptHistoryNoDeps.pipe(Component.provide([ReadHistory.layer, ReadAnchor.layer], { local: true }))

export default { component: PromptHistory, events: IslandEvents } satisfies IslandModule
