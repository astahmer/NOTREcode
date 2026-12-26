import { type Draft as AnswerDraft, type FileAction, fileDrop, fileInput, filesView, DraftFiles } from '@notrecode/threads/web/answer-files'
import { Component, Mount } from '@effect/ui'
import type { Html } from '@effect/ui/html'
import { Checkbox, RadioGroup } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { choiceMark } from '@notrecode/web-plugin/choice-mark'
import { composerDrafted, PluginComposer } from '@notrecode/web-plugin/composer'
import { classes } from '@notrecode/web-plugin/design'
import { InlineMarkdown, markdownNodes } from '@notrecode/web-plugin/markdown'
import { prose } from '@notrecode/web-plugin/markdown-blocks'
import { Ui } from '@notrecode/web-plugin/parts'
import { SandboxedPage } from '@notrecode/web-plugin/sandboxed-page'

/**
 * The one answer composer of a question: its choices as radio or check rows, the agent's proposed reply with one press
 * to confirm it, an optional typed answer, then Answer and Skip. The Questions panel's open row and the timeline card
 * under a `questions.ask` row both draw it, so a question answers the same way wherever a person meets it, and both send
 * the same `questions.answer` input (`QuestionAnswer.inputOf`). Answering stays a person's press: nothing here answers
 * on its own.
 *
 * Reimplements the question composer of `@dshfiles/user-questions` and the sandboxed preview of `@dshfiles/html-render`
 * (MIT, React): the question and its choices' descriptions are Markdown, a ```html preview fence in them draws in the
 * sandboxed frame artifacts use (`@notrecode/web-plugin/sandboxed-page`), and a preview may run scripts, but only in an
 * opaque origin with no network.
 */

interface AnswerOption {
  readonly label: string
  readonly description: string | null
  /** The asker's recommended choice: marked, and what a timeout answers with. */
  readonly recommended: boolean
  /** Self-contained HTML drawn under the choice in a sandboxed frame; null without one. */
  readonly preview: string | null
}

interface BodyOptions<M> {
  /** What the form's data attributes name: a panel row id, or the question id on the card. */
  readonly id: string
  /** The thread the question was asked in: the `@` list's rows are relative to it, `''` for none. */
  readonly threadId: string
  readonly options: ReadonlyArray<AnswerOption>
  readonly multiSelect: boolean
  readonly allowCustom: boolean
  readonly draft: AnswerDraft
  /** The agent's reading of the person's own reply, in words, with the message it came from; null without one. */
  readonly proposal: { readonly messageId: string; readonly text: string } | null
  readonly busy: boolean
  readonly onChoice: (label: string) => M
  readonly onFile: (action: FileAction) => M
  readonly onTyped: (text: string) => M
  /** What Enter in the own-answer field sends; with none, Enter breaks the line. */
  readonly onSend?: M | undefined
  readonly onUseReply: (messageId: string) => M
  /** The own-answer field's hint, instead of "Your answer". */
  readonly placeholder?: string | undefined
}

interface FormOptions<M> extends BodyOptions<M> {
  readonly answer: M
  readonly skip: M
}

interface ActionsOptions<M> {
  readonly id: string
  readonly busy: boolean
  readonly canAnswer: boolean
  readonly answerLabel: string
  readonly answer: M
  readonly skip: M
}

/** On the composer a tall form scrolls inside its box: the row that sends the answer stays at the box's foot. */
export const stickyActions = css.class({
  '[data-dock-approval] &': {
    position: 'sticky',
    // One pixel up, so the edge drawn under it (`boxShadow`) stays in the box while the card's own border is scrolled away;
    // at the card's end the two lie on each other.
    bottom: '1px',
    zIndex: 1,
    // Edge to edge over the card's padding, so no text shows beside or under the buttons.
    marginInline: -1.5,
    paddingInline: 1.5,
    paddingBlock: 1,
    marginBottom: -1,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    borderBottomLeftRadius: 'sm',
    borderBottomRightRadius: 'sm',
    backgroundColor: 'bg',
    $raw: { boxShadow: '0 1px 0 var(--notre-color-border)' },
  },
})

const styles = {
  area: css.class({ display: 'flex', flexDirection: 'column', gap: 1 }),
  /** The choices, one 32 px row each on a pointer (44 on touch), with no gap: a list, not separate buttons. */
  choices: css.class({ display: 'flex', flexDirection: 'column', gap: 0 }),
  choice: css.class({
    display: 'flex',
    alignItems: 'flex-start',
    gap: 1.5,
    width: '100%',
    minHeight: '32px',
    // The ring starts on the question's text edge: the row reaches back over its own 8 px padding and hairline.
    marginInlineStart: '-9px',
    // On the composer it reaches as far past the right edge.
    '[data-dock-approval] &': { width: 'calc(100% + 18px)' },
    paddingInline: 1,
    paddingBlock: 0.5,
    textAlign: 'left',
    font: 'inherit',
    fontSize: 'sm',
    color: 'inherit',
    cursor: 'pointer',
    borderRadius: 'sm',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'transparent',
    backgroundColor: 'transparent',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent' },
    phone: { minHeight: '44px' },
  }),
  /** The kit's radio or check mark, on the label's first line. */
  mark: css.class({ marginTop: 0.25 }),
  body: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0 }),
  labelRow: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1 }),
  label: css.class({ fontSize: 'sm', color: 'fg' }),
  note: css.class({ fontSize: '2xs', color: 'fg-muted' }),
  /** A choice's Markdown description under its row, on the label's edge (the 16 px mark and its 12 px gap). */
  blockNote: css.class({ paddingInlineStart: '28px', fontSize: 'xs', color: 'fg-muted' }),
  preview: css.class({
    display: 'block',
    boxSizing: 'border-box',
    width: '100%',
    height: '320px',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'bg',
    '&[data-choice-preview]': { height: '200px' },
  }),
  proposal: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: 1,
    padding: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'bg-muted',
  }),
  proposalText: css.class({ margin: 0, fontSize: 'sm', color: 'fg', overflowWrap: 'anywhere' }),
  /** Holds the field's `@` list host and the field: the list hangs off the field. */
  composerHost: css.class({ position: 'relative', display: 'flex', flexDirection: 'column', minWidth: 0 }),
  input: css.class({
    position: 'relative',
    display: 'block',
    maxHeight: '40dvh',
    overflowY: 'auto',
    boxSizing: 'border-box',
    width: '100%',
    minHeight: '44px',
    padding: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    // At rest the field sits in the card's hairline; with the caret its edge darkens.
    _focus: { borderColor: 'border-strong' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent', outlineOffset: '-1px' },
    // The draft grows with its words up to 40 % of the window, then scrolls.
    phone: { fontSize: 'field' },
  }),
  // Answer and Skip share one right-aligned line, 32 px on a pointer and 44 on touch.
  actions: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 1,
    minHeight: '32px',
    phone: { minHeight: '44px' },
  }),
  action: css.class({
    minHeight: '32px',
    minWidth: '28px',
    paddingInline: 1.5,
    borderRadius: 'sm',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'xs',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    '&[disabled]': { opacity: 0.5, cursor: 'default' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent' },
    phone: { minHeight: '44px', minWidth: '44px', fontSize: 'sm' },
  }),
  primary: css.class({
    minHeight: '32px',
    minWidth: '28px',
    paddingInline: 1.5,
    borderRadius: 'sm',
    borderWidth: '1px',
    borderStyle: 'solid',
    // Filled accent once there is something to send: the one primary action of the composer.
    borderColor: 'accent',
    backgroundColor: 'accent',
    color: 'accent-fg',
    font: 'inherit',
    fontSize: 'xs',
    cursor: 'pointer',
    _hover: { opacity: 0.9 },
    // Nothing to send yet: a muted fill and muted ink, clearly off, never a faded accent that still reads as a press.
    '&[disabled]': { borderColor: 'border', backgroundColor: 'bg-muted', color: 'fg-subtle', cursor: 'default', _hover: { opacity: 1 } },
    '&:focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent' },
    phone: { minHeight: '44px', minWidth: '44px', fontSize: 'sm' },
  }),
}

/** One piece of a question's rich text: Markdown, or the HTML of a closed ```html preview fence with its optional title. */
type RichPart = { readonly _tag: 'Markdown'; readonly text: string } | { readonly _tag: 'Html'; readonly html: string; readonly title: string }

const previewOpener = /^```html preview(?:[ \t]+(.*))?$/u

/** Words a choice's row cannot hold: a link, a block, a fence. They draw under the row instead, so a link stays a link. */
const blockMarkdown = /\n|\]\(|```/u

export class QuestionAnswer {
  /** A toggle: a single-choice question keeps one label, a multiple-choice one adds or drops it. */
  static readonly toggled = (input: {
    readonly selected: ReadonlyArray<string>
    readonly multiSelect: boolean
    readonly label: string
  }): ReadonlyArray<string> =>
    input.selected.includes(input.label)
      ? input.selected.filter(each => each !== input.label)
      : input.multiSelect
        ? [...input.selected, input.label]
        : [input.label]

  /** Something to send: a choice or typed words. Skip sends neither. */
  static readonly ready = (draft: AnswerDraft, allowCustom = true): boolean =>
    DraftFiles.heldBy(draft) === '' && (draft.selected.length > 0 || draft.custom.trim() !== '' || (allowCustom && !!draft.attachments?.length))

  /** What `questions.answer` takes for a draft: an empty typed answer is left out, so a draft with nothing chosen skips. */
  static readonly inputOf = (input: { readonly id: string; readonly draft: AnswerDraft }) => {
    const text = input.draft.custom.trim()
    return {
      id: input.id,
      selected: input.draft.selected,
      ...(text === '' ? {} : { custom: text }),
      ...(input.draft.attachments?.length ? { attachments: input.draft.attachments } : {}),
    }
  }

  /** An answer's or a proposal's words: the choices, then the typed reply in quotes. */
  static readonly wordsOf = (answer: {
    readonly selected: ReadonlyArray<string>
    readonly attachments?: AnswerDraft['attachments']
    readonly custom: string | null
  }): string =>
    [
      ...answer.selected,
      ...(answer.attachments ?? []).map(file => file.name ?? file.uri),
      ...(answer.custom === null || answer.custom === '' ? [] : [`“${answer.custom}”`]),
    ].join(', ')

  /** A sandboxed preview frame: scripts run, but with no same origin and no network they reach neither the page nor the kernel. */
  static readonly preview = <M>(h: Html.H<M>, options: { readonly html: string; readonly label: string; readonly choice: boolean }) =>
    SandboxedPage.frame(h, { label: options.label, html: options.html, fit: { min: 48, max: options.choice ? 200 : 320 } })
      .attr('data-choice-preview', options.choice ? '' : undefined)
      .class(styles.preview)

  /**
   * A question's or a choice's text split into Markdown and the closed ```html preview fences in it, in order. An unclosed
   * fence, or a plain ```html one, stays Markdown and draws as code: markup runs only inside the sandboxed frame.
   */
  static readonly richParts = (text: string): ReadonlyArray<RichPart> => {
    const parts: Array<RichPart> = []
    const lines = text.split('\n')
    let markdown: Array<string> = []
    let at = 0
    while (at < lines.length) {
      const line = lines[at] ?? ''
      const opener = previewOpener.exec(line.trimEnd())
      const close = opener === null ? -1 : lines.findIndex((each, index) => index > at && each.trim() === '```')
      if (opener === null || close === -1) {
        markdown.push(line)
        at += 1
        continue
      }
      if (markdown.join('\n').trim() !== '') parts.push({ _tag: 'Markdown', text: markdown.join('\n') })
      markdown = []
      parts.push({ _tag: 'Html', html: lines.slice(at + 1, close).join('\n'), title: opener[1]?.trim() ?? '' })
      at = close + 1
    }
    if (markdown.join('\n').trim() !== '') parts.push({ _tag: 'Markdown', text: markdown.join('\n') })
    return parts
  }

  /** Rich text as the form draws it: Markdown in the shared prose column, each preview fence in its sandboxed frame. */
  static readonly rich = <M>(h: Html.H<M>, options: { readonly text: string; readonly label: string }) =>
    QuestionAnswer.richParts(options.text).map((part, index) =>
      part._tag === 'Markdown'
        ? h.div
            .key(`md:${index}`)
            .class(prose)
            .children(...markdownNodes(h, part.text))
        : QuestionAnswer.preview(h, { html: part.html, label: part.title === '' ? options.label : part.title, choice: false })
            .key(`html:${index}`)
            .attr('data-question-html', ''),
    )

  /** One choice's row as a kit radio or checkbox (`element`, its indicator inside), then its block note and preview. */
  static readonly choiceRow = <M, Row>(
    h: Html.H<M>,
    options: { readonly id: string; readonly option: AnswerOption; readonly row: (button: ReturnType<Html.H<M>['button']['attr']>) => Row },
  ) => {
    const { option } = options
    return [
      options.row(
        h.button
          .key(option.label)
          .attr('type', 'button')
          .attr('data-question-choice', option.label)
          .attr('data-recommended', option.recommended ? '' : undefined)
          .attr('aria-describedby', QuestionAnswer.noteId(options))
          .class(styles.choice),
      ),
      ...QuestionAnswer.choiceBelow(h, options),
    ]
  }

  /** The id of a choice's note under its row, for the row's `aria-describedby`; undefined when its row holds the words. */
  static readonly noteId = (options: { readonly id: string; readonly option: AnswerOption }): string | undefined =>
    blockMarkdown.test(options.option.description ?? '') ? `question-choice-note:${options.id}:${options.option.label}` : undefined

  /** What a choice's row cannot hold, under it: a block description, then its preview. */
  static readonly choiceBelow = <M>(h: Html.H<M>, options: { readonly id: string; readonly option: AnswerOption }) => {
    const { option } = options
    const noteId = QuestionAnswer.noteId(options)
    return [
      ...(noteId !== undefined
        ? [
            h.div
              .key(`note:${option.label}`)
              .attr('id', noteId)
              .attr('data-question-choice-note', option.label)
              .class(styles.blockNote)
              .children(...QuestionAnswer.rich(h, { text: option.description ?? '', label: `Preview: ${option.label}` })),
          ]
        : []),
      ...(option.preview === null
        ? []
        : [QuestionAnswer.preview(h, { html: option.preview, label: `Preview: ${option.label}`, choice: true }).key(`preview:${option.label}`)]),
    ]
  }

  /** A choice's words beside its mark: the label, the Recommended badge, and a one-line description. */
  static readonly choiceBody = <M>(h: Html.H<M>, option: AnswerOption) => {
    const description = option.description ?? ''
    return h.span
      .class(styles.body)
      .children(
        h.span
          .class(styles.labelRow)
          .children(
            h.span.class(styles.label).children(option.label),
            ...(option.recommended ? [h.span.class(Ui.badgeTones.accent).attr('data-question-recommended', '').children('Recommended')] : []),
          ),
        ...(description === '' || blockMarkdown.test(description) ? [] : [h.span.class(styles.note).children(...InlineMarkdown(h, description))]),
      )
  }

  /** The choices: one kit `RadioGroup` for a single answer, a kit `Checkbox` per choice for several. */
  static readonly choices = <M>(h: Html.H<M>, options: BodyOptions<M>) =>
    options.multiSelect
      ? h.div
          .class(styles.choices)
          .attr('role', 'group')
          .attr('aria-label', 'Choices')
          .children(
            ...options.options.flatMap(option =>
              QuestionAnswer.choiceRow(h, {
                id: options.id,
                option,
                row: button =>
                  Checkbox(h, {
                    key: `choice:${options.id}:${option.label}`,
                    props: { checked: options.draft.selected.includes(option.label) },
                    onEmit: { Toggled: () => options.onChoice(option.label) },
                    view: checkbox =>
                      checkbox
                        .root(button)
                        .children(checkbox.indicator(h.span.class(classes(choiceMark.box, styles.mark))), QuestionAnswer.choiceBody(h, option)),
                  }),
              }),
            ),
          )
      : RadioGroup(h, {
          key: `choices:${options.id}`,
          props: { value: options.draft.selected[0] ?? null, items: options.options.map(option => ({ value: option.label })) },
          onEmit: { Picked: ({ value }) => options.onChoice(value) },
          view: group =>
            group.root(h.div.class(styles.choices).attr('aria-label', 'Choices')).children(
              ...options.options.flatMap(option =>
                QuestionAnswer.choiceRow(h, {
                  id: options.id,
                  option,
                  row: button => {
                    const radio = group
                      .radio({ element: button, value: option.label })
                      .children(
                        group.indicator({ element: h.span.class(classes(choiceMark.radio, styles.mark)), value: option.label, keepMounted: true }),
                        QuestionAnswer.choiceBody(h, option),
                      )
                    // The kit radio emits nothing for the value already picked, so the picked choice's own click clears it.
                    return options.draft.selected[0] === option.label ? radio.on('click', options.onChoice(option.label)) : radio
                  },
                }),
              ),
            ),
        })

  /**
   * The own-answer field: the thread composer the page lends (`@` and `/` references drawn as chips), never a bare
   * textarea, with its completion list hung off the field. Enter sends what `onSend` names, Shift+Enter breaks the line.
   */
  static readonly composer = <M>(
    h: Html.H<M>,
    options: Pick<BodyOptions<M>, 'id' | 'threadId' | 'options' | 'draft' | 'onTyped' | 'onSend' | 'placeholder'>,
  ) => {
    const menuId = `question-answer-${options.id}-mentions`
    const placeholder = options.placeholder ?? (options.options.length === 0 ? 'Your answer' : 'Or type your own answer')
    return h.div.class(styles.composerHost).children(
      h.div
        .attr('data-thread', options.threadId)
        .attr('data-menu-id', menuId)
        .onMount(PluginComposer.Completion({}).pipe(Mount.map(() => Component.noop))),
      h.form
        .attr('data-question-own-answer-form', options.id)
        .on('submit', () => options.onSend, { preventDefault: true })
        .children(
          PluginComposer.Editor(h)
            .attr('data-question-own-answer', options.id)
            .attr('role', 'textbox')
            .attr('aria-multiline', 'true')
            .attr('aria-label', 'Your answer')
            .attr('placeholder', placeholder)
            .class(classes(styles.input, PluginComposer.field))
            .value(options.draft.custom)
            .on(composerDrafted, ({ value }) => options.onTyped(value))
            .on('keydown', ({ key, shift, alt, composing }) => (composing || key !== 'Enter' || shift || alt ? undefined : options.onSend), {
              preventDefault: true,
            }),
        ),
    )
  }

  /** The agent's reading of the person's own reply, confirmed with one press. */
  static readonly proposal = <M>(
    h: Html.H<M>,
    options: { readonly messageId: string; readonly text: string; readonly busy: boolean; readonly onUseReply: (messageId: string) => M },
  ) =>
    h.div.class(styles.proposal).children(
      h.p.class(styles.proposalText).children(options.text),
      h.button
        .attr('type', 'button')
        .class(styles.primary)
        .attr('disabled', options.busy ? '' : undefined)
        .attr('data-question-use-reply', options.messageId)
        .on('click', () => options.onUseReply(options.messageId))
        .children('Use this reply'),
    )

  /** The choices, proposal and own-answer field of one question, in order. */
  static readonly body = <M>(h: Html.H<M>, options: BodyOptions<M>) => [
    QuestionAnswer.choices(h, options),
    filesView(h, options.draft, options.onFile, styles.action, options.busy, options.id),
    options.proposal !== null && QuestionAnswer.proposal(h, { ...options.proposal, busy: options.busy, onUseReply: options.onUseReply }),
    ...(options.allowCustom ? [QuestionAnswer.composer(h, options)] : []),
  ]

  /** The choices, proposal and own-answer field of one question, without the Answer and Skip row. */
  static readonly fields = <M>(h: Html.H<M>, options: BodyOptions<M>) =>
    h.div
      .class(styles.area)
      .attr('data-question-answer', options.id)
      .onMount(fileInput({ id: options.id }).pipe(Mount.map(files => options.onFile({ _tag: 'Add', files }))))
      .dropTarget(fileDrop)
      .on('drop', ({ files }) => options.onFile({ _tag: 'Add', files }))
      .children(...QuestionAnswer.body(h, options))

  /** The Answer and Skip row of one question's form. */
  static readonly actions = <M>(h: Html.H<M>, options: ActionsOptions<M>) =>
    h.div.class(classes(styles.actions, stickyActions)).children(
      h.button
        .attr('type', 'button')
        .class(styles.primary)
        .attr('disabled', !options.busy && options.canAnswer ? undefined : '')
        .attr('data-question-submit', options.id)
        .on('click', () => options.answer)
        .children(options.busy ? 'Sending…' : options.answerLabel),
      h.button
        .attr('type', 'button')
        .attr('data-question-skip', options.id)
        .attr('disabled', options.busy ? '' : undefined)
        .class(styles.action)
        .on('click', () => options.skip)
        .children('Skip'),
    )

  static readonly form = <M>(h: Html.H<M>, options: FormOptions<M>) =>
    h.div
      .class(styles.area)
      .attr('data-question-answer', options.id)
      .onMount(fileInput({}).pipe(Mount.map(files => options.onFile({ _tag: 'Add', files }))))
      .dropTarget(fileDrop)
      .on('drop', ({ files }) => options.onFile({ _tag: 'Add', files }))
      .children(
        ...QuestionAnswer.body(h, {
          ...options,
          onSend: QuestionAnswer.ready(options.draft, options.allowCustom) && !options.busy ? options.answer : undefined,
        }),
        QuestionAnswer.actions(h, {
          id: options.id,
          busy: options.busy,
          canAnswer: QuestionAnswer.ready(options.draft, options.allowCustom),
          answerLabel: 'Answer',
          answer: options.answer,
          skip: options.skip,
        }),
      )

  /** The quiet outlined button the composer's Skip wears, for a view's other secondary actions. */
  static readonly actionClass = styles.action
}
