import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { srOnly } from '@notrecode/web-plugin/design'
import { panelClasses, panelIcons, PanelParts } from '@notrecode/web-plugin/panel'
import { toasts } from '@notrecode/web-plugin/toast'
import { describeError } from '@notrecode/web-plugin/errors'
import { PanelUrl } from '@notrecode/web-plugin/url-state'
import { Effect, Layer, Schema, Stream } from 'effect'
import { askPerson } from '@notrecode/web-plugin/ask-person'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import { PromptMutation, promptsList, promptsRemove, promptsSave, SavedPrompt } from '../contracts.ts'

/**
 * The Prompts panel: the library `prompts.save`/`prompts.list`/`prompts.remove` keep, with the search box the plugin's own
 * matcher ranks, the text of one prompt, a Copy, the form that saves a new one and a Remove that asks first.
 *
 * An Effect UI island (`effect-ui/island.ts`), contributed by the plugin's own `ui-metadata.ts`: every read and write is
 * one of the plugin's operations, so a person, an agent and `notre tool prompts.*` work on the same rows.
 *
 * Three rules this view keeps, because a prompt is text a person will paste into a composer:
 *
 * 1. **The search is the server's.** The box calls `prompts.list` with `search`, so the rows are exactly the ones an
 *    agent gets from the same query; the panel never filters a copy it already holds.
 * 2. **A body is text, never markup.** The open prompt draws in one `<pre>` (escaped by the HTML builder): Markdown and
 *    any HTML a saved prompt holds stay characters.
 * 3. **A removal asks first, and a Copy copies.** Remove names the prompt and waits for a second press; Copy writes the
 *    body to this browser's clipboard. Pasting a prompt into the composer is the composer's own business, not this pane's.
 */

/** What a copy says once the clipboard took it. */
export const copiedNote = (title: string): string => `Copied “${title}”: paste it wherever you write the next prompt.`

/**
 * What a copy says when this browser has no clipboard: an insecure page, or a browser that answers no. Effect UI cannot
 * reach the clipboard itself, and a silent failure would look like a copy that worked.
 */
export const clipboardHint =
  'This page cannot reach the clipboard (it needs https or localhost, and a browser that allows it): select the text and copy it, or read it in the terminal.'

/** Why a clipboard write failed, as its own error: the browser's reason kept, and the way out in `hint`. */
export class ClipboardRefused extends Schema.TaggedError<ClipboardRefused>()('ClipboardRefused', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** This panel's shareable state: its search (`p.prompt-stash.<panel>.q`). */
export const promptsUrl = PanelUrl.make({ plugin: 'prompt-stash', fields: { q: Schema.String }, defaults: { q: '' } })

export const PromptsMessage = UiSchema.TaggedEnum({
  /** This panel's URL state, as it opened or as Back and Forward left it. */
  ReadUrl: { q: Schema.String },
  Loaded: { prompts: Schema.Array(SavedPrompt) },
  TypedQuery: { value: Schema.String },
  ClickedOpen: { id: Schema.String },
  Closed: {},
  ClickedCopy: { id: Schema.String },
  Copied: { title: Schema.String },
  TypedTitle: { value: Schema.String },
  TypedText: { value: Schema.String },
  ClickedSave: {},
  Saved: { mutation: PromptMutation },
  ClickedRemove: { id: Schema.String },
  CancelledRemove: {},
  ClickedRemoveConfirmed: { id: Schema.String },
  Removed: { mutation: PromptMutation },
  Failed: { message: Schema.String },
})

/** The library as `prompts.list` answers it, newest edit first. */
export class LoadPrompts extends Command.Service<LoadPrompts>()('prompts-island/LoadPrompts', {
  args: { search: Schema.String },
  success: PromptsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ search }: { readonly search: string }) =>
        client.invoke(promptsList, search.trim() === '' ? {} : { search }).pipe(
          Effect.match({
            onSuccess: listed => PromptsMessage.Loaded({ prompts: listed.prompts }),
            onFailure: error => PromptsMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** A new prompt from the form (`prompts.save`): an empty title lets the library label it from the first line. */
export class SavePrompt extends Command.Service<SavePrompt>()('prompts-island/SavePrompt', {
  args: { title: Schema.String, text: Schema.String },
  success: PromptsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ title, text }: { readonly title: string; readonly text: string }) => {
        // An empty title is omitted, not sent as `''`: the library then labels the prompt from the first line.
        const input = title.trim() === '' ? { text, expectedRevision: null } : { text, title, expectedRevision: null }
        return client.invoke(promptsSave, input).pipe(
          Effect.match({
            onSuccess: mutation => PromptsMessage.Saved({ mutation }),
            onFailure: error => PromptsMessage.Failed({ message: describeError(error) }),
          }),
        )
      }
    }),
  )
}

/** One prompt deleted at the revision this panel read (`prompts.remove`), only after the second press. */
/** Removal asks a person first, in the page dialog: a yes is `ClickedRemoveConfirmed`, a no keeps the prompt. */
export class AskRemove extends Command.Service<AskRemove>()('prompts-island/AskRemove', {
  args: { id: Schema.String, title: Schema.String },
  success: PromptsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dialogs = yield* PageDialog

      return ({ id, title }: { readonly id: string; readonly title: string }) =>
        askPerson<typeof PromptsMessage.Type>(dialogs, {
          plugin: 'prompt-stash',
          title: `Remove “${title}”?`,
          body: 'The body is gone for good, and no read brings it back.',
          confirmLabel: 'Remove it',
          tone: 'danger',
          yes: PromptsMessage.ClickedRemoveConfirmed({ id }),
          no: PromptsMessage.CancelledRemove(),
          busy: message => PromptsMessage.Failed({ message }),
        })
    }),
  )
}

export class RemovePrompt extends Command.Service<RemovePrompt>()('prompts-island/RemovePrompt', {
  args: { id: Schema.String, revision: Schema.String },
  success: PromptsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id, revision }: { readonly id: string; readonly revision: string }) =>
        client.invoke(promptsRemove, { id, expectedRevision: revision, confirm: true }).pipe(
          Effect.match({
            onSuccess: mutation => PromptsMessage.Removed({ mutation }),
            onFailure: error => PromptsMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** The prompt body on this browser's clipboard, which is what Copy means here. */
export class CopyPrompt extends Command.Service<CopyPrompt>()('prompts-island/CopyPrompt', {
  args: { title: Schema.String, text: Schema.String },
  success: PromptsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ title, text }: { readonly title: string; readonly text: string }) =>
      Effect.suspend(() => {
        // oxlint-disable-next-line notrecode/no-secure-context-api -- guarded: a page without a secure context gets the clipboard hint
        const clipboard = globalThis.navigator?.clipboard
        return clipboard === undefined
          ? Effect.succeed(PromptsMessage.Failed({ message: clipboardHint }))
          : Effect.tryPromise({
              try: () => clipboard.writeText(text),
              catch: cause => new ClipboardRefused({ message: cause instanceof Error ? cause.message : String(cause), hint: clipboardHint }),
            }).pipe(
              Effect.match({
                onSuccess: () => PromptsMessage.Copied({ title }),
                onFailure: () => PromptsMessage.Failed({ message: clipboardHint }),
              }),
            )
      }),
    ),
  )
}

/** What a write's outcome says: only `applied` changed the library, and the other two keep the rows as they were. */
export const mutationNote = (kind: PromptMutation['kind']): string =>
  kind === 'applied'
    ? 'Saved.'
    : kind === 'limit'
      ? 'The library is full: remove a prompt, or raise `prompt-stash.maxPrompts` in Settings › Plugins. Nothing changed.'
      : 'This prompt changed elsewhere since this panel read it: the rows are the newer library, so read it and retry.'

const styles = {
  row: css.class({
    display: 'flex',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: 1,
    paddingBlock: 1.25,
    paddingInline: 2,
    flexWrap: 'wrap',
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
    _hover: { backgroundColor: 'bg-hover' },
    '&[data-open="true"]': { backgroundColor: 'bg-active' },
  }),
  head: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0 }),
  title: css.class({ fontSize: 'sm', fontWeight: 'medium', overflowWrap: 'anywhere' }),
  facts: css.class({ color: 'fg-muted', fontSize: 'xs', fontFamily: 'mono', fontVariantNumeric: 'tabular-nums' }),
  open: css.class({ display: 'flex', flexDirection: 'column', gap: 1 }),
  /** The body as characters: monospace, wrapped, never interpreted. */
  body: css.class({
    margin: 0,
    paddingBlock: 1.25,
    paddingInline: 1.75,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    fontFamily: 'mono',
    fontSize: 'sm',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  }),
  textarea: css.class({
    minHeight: '120px',
    paddingBlock: 1,
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg',
    color: 'fg',
    fontFamily: 'mono',
    fontSize: 'sm',
  }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', gap: 1 }),
}

const PromptsModel = Schema.Struct({
  prompts: Schema.Array(SavedPrompt),
  /** What the search box holds; the rows are `prompts.list`'s answer for it, never a filter of an earlier one. */
  query: Schema.String,
  /** The prompt whose body is open; `''` until one is opened. */
  openId: Schema.String,
  /** The Save form's two fields, kept in this instance alone. */
  title: Schema.String,
  text: Schema.String,
  /** The prompt whose removal waits for a second press. */
  confirmId: Schema.String,
  notice: Schema.String,
  error: Schema.String,
  received: Schema.Boolean,
  busy: Schema.Boolean,
})

type PromptsModel = typeof PromptsModel.Type

const PromptsDef = Html.component({ name: 'Prompts', model: PromptsModel, message: PromptsMessage, events: IslandEvents })

/** `2026-11-29 14:02` in UTC: the same instant in every reader's browser. */
const moment = (at: number): string => new Date(at).toISOString().slice(0, 16).replace('T', ' ')

const promptOf = (model: PromptsModel, id: string): SavedPrompt | undefined => model.prompts.find(prompt => prompt.id === id)

/** The body as the open prompt draws it: one escaped block, so markup stays characters. */
const openView = PromptsDef.fragment((h, model: PromptsModel, prompt: SavedPrompt) =>
  h.div
    .attr('data-prompt-open', prompt.id)
    .class(styles.open)
    .children(
      h.pre.attr('data-prompt-text', '').class(styles.body).children(prompt.text),
      h.div.class(styles.actions).children(
        Button(h, { props: { type: 'button', disabled: model.busy }, onPress: PromptsMessage.ClickedCopy({ id: prompt.id }) })
          .attr('data-prompt-action', 'copy')
          .class(buttonClasses.primarySm)
          .children('Copy'),
        Button(h, { props: { type: 'button' }, onPress: PromptsMessage.Closed() })
          .attr('data-prompt-action', 'close')
          .class(buttonClasses.secondarySm)
          .children('Close'),
      ),
    ),
)

/** One prompt line: its title, when it was last edited, and the two presses that read or remove it. */
const promptRow = PromptsDef.fragment((h, model: PromptsModel, prompt: SavedPrompt) =>
  h.li
    .key(prompt.id)
    .attr('data-prompt', prompt.id)
    .attr('data-open', String(prompt.id === model.openId))
    .class(styles.row)
    .children(
      h.div.class(styles.head).children(
        h.span.class(styles.title).children(prompt.title),
        h.span
          .attr('data-prompt-updated', '')
          .class(styles.facts)
          .children(`edited ${moment(prompt.updatedAt)}`),
      ),
      h.div.class(styles.actions).children(
        Button(h, { props: { type: 'button', disabled: model.busy }, onPress: PromptsMessage.ClickedOpen({ id: prompt.id }) })
          .attr('data-prompt-action', 'open')
          .class(buttonClasses.secondarySm)
          .children('Open'),
        Button(h, { props: { type: 'button', disabled: model.busy }, onPress: PromptsMessage.ClickedRemove({ id: prompt.id }) })
          .attr('data-prompt-action', 'remove')
          .class(buttonClasses.danger)
          .children('Remove'),
      ),
    ),
)

/** The Save form: a title the library fills from the first line when it is left empty, and the body itself. */
const saveForm = PromptsDef.fragment((h, model: PromptsModel) =>
  h.div
    .attr('data-prompts-save', '')
    .class(panelClasses.card)
    .children(
      h.h2.class(panelClasses.sectionTitle).children('Save a prompt'),
      h.label.class(panelClasses.field).children(
        'Title (optional)',
        h.input
          .attr('data-prompts-title', '')
          .attr('type', 'text')
          .attr('aria-label', 'Title')
          .attr('placeholder', 'Review the diff')
          .class(panelClasses.input)
          .value(model.title)
          .on('input', ({ value }) => PromptsMessage.TypedTitle({ value })),
      ),
      h.label.class(panelClasses.field).children(
        'Prompt',
        h.textarea
          .attr('data-prompts-text', '')
          .attr('aria-label', 'The prompt to save')
          .attr('rows', '6')
          .attr('placeholder', 'Review the diff before merging.\nCheck the edge cases a test would catch.')
          .class(styles.textarea)
          .value(model.text)
          .on('input', ({ value }) => PromptsMessage.TypedText({ value })),
      ),
      h.div.class(styles.actions).children(
        Button(h, { props: { type: 'button', disabled: model.busy || model.text.trim() === '' }, onPress: PromptsMessage.ClickedSave() })
          .attr('data-prompt-action', 'save')
          .class(buttonClasses.primarySm)
          .children('Save prompt'),
      ),
    ),
)

export const PromptsNoDeps = PromptsDef.make({
  init: $ =>
    $.set({ received: false, prompts: [], query: '', openId: '', title: '', text: '', confirmId: '', notice: '', error: '', busy: false }).run(
      promptsUrl.load(values => PromptsMessage.ReadUrl(values)),
      LoadPrompts.make({ search: '' }),
    ),
  update: {
    Loaded: ($, { prompts }) => $.evolve({ received: true, prompts: [...prompts], busy: false, error: '' }),
    ReadUrl: ($, { q }) =>
      q === $.model.query ? $.evolve({}) : $.evolve({ query: q, openId: '', confirmId: '', busy: true, error: '' }).run(LoadPrompts.make({ search: q })),
    TypedQuery: ($, { value }) =>
      $.evolve({ query: value, openId: '', confirmId: '', busy: true, error: '' }).run(promptsUrl.save({ q: value }), LoadPrompts.make({ search: value })),
    ClickedOpen: ($, { id }) => $.evolve({ openId: id, confirmId: '', notice: '', error: '' }),
    Closed: $ => $.evolve({ openId: '' }),
    ClickedCopy: ($, { id }) => {
      const prompt = promptOf($.model, id)
      return prompt === undefined
        ? $.evolve({ error: 'That prompt is gone from the library: it changed elsewhere, so read the list again.' })
        : $.run(CopyPrompt.make({ title: prompt.title, text: prompt.text }))
    },
    Copied: ($, { title }) => {
      toasts.show({ message: copiedNote(title) })
      return $.evolve({ notice: '', error: '' })
    },
    TypedTitle: ($, { value }) => $.evolve({ title: value }),
    TypedText: ($, { value }) => $.evolve({ text: value }),
    ClickedSave: $ =>
      $.model.text.trim() === '' ? $ : $.evolve({ busy: true, notice: '', error: '' }).run(SavePrompt.make({ title: $.model.title, text: $.model.text })),
    Saved: ($, { mutation }) =>
      // The library answers the write itself, so the rows are its snapshot: no second read can race it.
      mutation.kind === 'applied'
        ? $.evolve({
            prompts: [...mutation.prompts],
            title: '',
            text: '',
            busy: false,
            openId: '',
            confirmId: '',
            notice: 'Saved: the prompt is at the top of the library.',
            error: '',
          })
        : $.evolve({ prompts: [...mutation.prompts], busy: false, notice: mutationNote(mutation.kind), error: '' }),
    ClickedRemove: ($, { id }) => {
      const prompt = promptOf($.model, id)
      return prompt === undefined ? $.evolve({}) : $.evolve({ confirmId: id, notice: '', error: '' }).run(AskRemove.make({ id, title: prompt.title }))
    },
    CancelledRemove: $ => $.evolve({ confirmId: '' }),
    ClickedRemoveConfirmed: ($, { id }) => {
      const prompt = promptOf($.model, id)
      return prompt === undefined
        ? $.evolve({ confirmId: '', error: 'That prompt is gone from the library: it changed elsewhere, so read the list again.' })
        : $.evolve({ busy: true, notice: '', error: '' }).run(RemovePrompt.make({ id: prompt.id, revision: prompt.revision }))
    },
    Removed: ($, { mutation }) =>
      $.evolve({
        prompts: [...mutation.prompts],
        confirmId: '',
        openId: '',
        busy: false,
        error: '',
        notice: mutation.kind === 'applied' ? 'Removed: no read brings that prompt back.' : mutationNote(mutation.kind),
      }),
    Failed: ($, { message }) => $.evolve({ busy: false, error: message, notice: '' }),
  },
  subscriptions: () => [Subscription.make('promptsUrl', promptsUrl.changes.pipe(Stream.map(values => PromptsMessage.ReadUrl(values))))],
  view: (h, model) => {
    const open = promptOf(model, model.openId)
    const filtered = model.query.trim() !== ''
    return h.section
      .attr('id', 'prompts-panel')
      .attr('aria-busy', String(model.busy))
      .attr('data-panel-page', '')
      .class(panelClasses.pageLane)
      .children(
        PanelParts.header(h, {
          title: 'Prompts',
          count: model.error === '' && !filtered ? model.prompts.length : undefined,
          subtitle: 'Prompts you saved to send again, from any thread.',
        }),
        model.error === ''
          ? h.p.attr('id', 'prompts-error').attr('data-prompts-error', '')
          : h.div.attr('data-prompts-error', '').children(PanelParts.error(h, { message: model.error, id: 'prompts-error' })),
        model.notice === ''
          ? []
          : h.p.attr('id', 'prompts-notice').attr('data-prompts-notice', '').attr('role', 'status').class(panelClasses.notice).children(model.notice),
        h.label.class(panelClasses.toolbar).children(
          h.span.class(srOnly).children('Search the library'),
          h.input
            .attr('id', 'prompts-search')
            .attr('data-prompts-search', '')
            .attr('type', 'search')
            .attr('aria-label', 'Search the library')
            .attr('placeholder', 'Search a title, a body, or characters you remember in order')
            .class(panelClasses.search)
            .value(model.query)
            .on('input', ({ value }) => PromptsMessage.TypedQuery({ value })),
        ),
        !model.received
          ? model.error === ''
            ? PanelParts.loading(h, { label: 'Reading prompts', marker: 'data-prompts-loading' })
            : []
          : model.prompts.length === 0
            ? model.error === ''
              ? // An empty library and an empty search read differently: the recovery is clearing the box or saving one.
                h.div.attr('data-prompts-empty', '').children(
                  filtered
                    ? PanelParts.empty(h, {
                        icon: panelIcons.search,
                        title: `No saved prompt matches “${model.query.trim()}”`,
                        text: 'Clear the search to see the library again.',
                      })
                    : PanelParts.empty(h, {
                        icon: panelIcons.list,
                        title: 'No saved prompt yet',
                        text: 'Write one below; a prompt saved from a terminal shows here too.',
                      }),
                )
              : []
            : h.ul
                .attr('id', 'prompts-list')
                .attr('data-prompts-list', '')
                .class(panelClasses.list)
                .children(...model.prompts.map(prompt => promptRow(h, model, prompt))),
        open === undefined ? [] : openView(h, model, open),
        saveForm(h, model),
      )
  },
})

/** What the panel tells the shell: the one upward event an island has (`effect-ui/island.ts`). */
export const PromptsEvents = IslandEvents

/** Prompts on Effect UI: every read and write goes through the page's own connection. */
export const Prompts = PromptsNoDeps.pipe(
  Component.provide([LoadPrompts.layer, SavePrompt.layer, RemovePrompt.layer, CopyPrompt.layer, AskRemove.layer.pipe(Layer.provide(PageDialog.layer))]),
)

export default { component: Prompts, events: PromptsEvents } satisfies IslandModule
