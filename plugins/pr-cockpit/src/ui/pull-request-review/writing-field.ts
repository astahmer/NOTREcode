import { Html } from '@effect/ui/html'
import { phoneTargets } from '@notrecode/web-plugin/design'
import type { ForgeLinks } from '../../domain/forge-links.ts'
import { COMMENT_MAX_LENGTH } from '../../domain/pull-request-review.ts'
import type { PullRequestTarget } from '../../domain/pull-request-target.ts'
import type { MentionSuggestion } from '../../domain/writing-completion.ts'
import { Markdown, parseMarkdown } from '../components/markdown.ts'
import { remarkLinkMessageFor } from '../pull-request-detail/remark-link-press.ts'
import { css } from '@notrecode/design/css'
import { ReviewMessage, reviewFieldKey } from './pull-request-review-message.ts'
import type { ReviewField } from './pull-request-review-message.ts'
import { reviewing } from './review-context.ts'
import type { ReviewH } from './review-context.ts'
import { completionRowsOf } from './writing-state.ts'
import type { WritingFieldState, WritingMode } from './writing-state.ts'

declare module '@effect/ui/html' {
  namespace Html {
    interface Events {
      readonly mousemove: Record<never, never>
    }
  }
}

export const ReviewFieldRef = Html.ref('ReviewField', 'textarea')
const WritingTabRef = Html.ref('WritingTab', 'button')

export const WRITING_COMPLETION_MAX_HEIGHT = 320
const WRITING_COMPLETION_GAP = 4

type WritingCompletionSide = 'above' | 'below'

export interface WritingCompletionPlacement {
  readonly side: WritingCompletionSide
  readonly maxHeight: number
}

// oxlint-disable-next-line antislop/no-export-bag -- the writing field view seam: the review and description editors, labels view and writing tests share field refs, placement, scrolling and surface helpers
export const writingCompletionPlacementOf = (input: {
  readonly fieldTop: number
  readonly fieldBottom: number
  readonly viewportHeight: number
  readonly maxHeight?: number
  readonly gap?: number
}): WritingCompletionPlacement => {
  const maxHeight = input.maxHeight ?? WRITING_COMPLETION_MAX_HEIGHT
  const gap = input.gap ?? WRITING_COMPLETION_GAP
  const below = input.viewportHeight - input.fieldBottom - gap
  const above = input.fieldTop - gap
  const side: WritingCompletionSide = below >= maxHeight ? 'below' : above >= maxHeight || above > below ? 'above' : 'below'
  const available = side === 'below' ? below : above
  const fitted = Math.max(0, Math.min(maxHeight, Math.floor(available)))
  return { side, maxHeight: Number.isFinite(fitted) ? fitted : maxHeight }
}

const writingCompletionPlacementFor = (base: string): WritingCompletionPlacement => {
  const document = globalThis.document
  if (document === undefined) {
    return { side: 'below', maxHeight: WRITING_COMPLETION_MAX_HEIGHT }
  }
  const root = document.querySelector(`[data-pr-writing-field="${base}"]`)
  const existing = root?.querySelector('[data-pr-writing-completions]')
  const keptSide = existing?.getAttribute('data-pr-writing-side')
  const keptMax = Number(existing?.getAttribute('data-pr-writing-max-height') ?? '')
  if ((keptSide === 'above' || keptSide === 'below') && Number.isFinite(keptMax) && keptMax > 0) {
    return { side: keptSide, maxHeight: keptMax }
  }
  const viewportHeight = globalThis.innerHeight ?? document.documentElement?.clientHeight ?? 0
  const rect = root?.getBoundingClientRect?.()
  if (rect === undefined || viewportHeight <= 0) {
    return { side: 'below', maxHeight: WRITING_COMPLETION_MAX_HEIGHT }
  }
  return writingCompletionPlacementOf({ fieldTop: rect.top, fieldBottom: rect.bottom, viewportHeight })
}

export const writingListScrollTopForRow = (input: {
  readonly listTop: number
  readonly listBottom: number
  readonly rowTop: number
  readonly rowBottom: number
  readonly scrollTop: number
}): number => {
  if (input.rowTop < input.listTop) {
    return Math.max(0, input.scrollTop - (input.listTop - input.rowTop))
  }
  if (input.rowBottom > input.listBottom) {
    return input.scrollTop + (input.rowBottom - input.listBottom)
  }
  return input.scrollTop
}

const writingListScrollbarHit = (listId: string, x: number, y: number): boolean => {
  const document = globalThis.document
  if (document === undefined) {
    return false
  }
  const list = document.getElementById(listId)
  if (list === null) {
    return false
  }
  const gutter = list.offsetWidth - list.clientWidth
  if (gutter <= 0) {
    return false
  }
  const rect = list.getBoundingClientRect()
  return x >= rect.right - gutter && x <= rect.right && y >= rect.top && y <= rect.bottom
}

export const scrollWritingOptionIntoList = (listId: string, optionId: string): void => {
  const document = globalThis.document
  if (document === undefined) {
    return
  }
  const list = document.getElementById(listId)
  const option = document.getElementById(optionId)
  if (list === null || option === null) {
    return
  }
  const listBox = list.getBoundingClientRect()
  const optionBox = option.getBoundingClientRect()
  const next = writingListScrollTopForRow({
    listTop: listBox.top,
    listBottom: listBox.bottom,
    rowTop: optionBox.top,
    rowBottom: optionBox.bottom,
    scrollTop: list.scrollTop,
  })
  if (next !== list.scrollTop) {
    list.scrollTop = next
  }
}

export const writingTabRefAt = (field: ReviewField, mode: WritingMode) => WritingTabRef.at(`${reviewFieldKey(field)}:${mode}`)

const styles = {
  root: css.class({ display: 'flex', flexDirection: 'column', minWidth: 0 }),
  tabsRow: css.class({ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0, paddingInline: 1.5, paddingTop: 0.75, paddingBottom: 0.5 }),
  tabs: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.25,
    padding: 0.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-muted',
  }),
  tab: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: '24px',
    paddingInline: 0.75,
    paddingBlock: 0.25,
    borderWidth: '0',
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    fontFamily: 'sans',
    fontSize: 'xs',
    fontWeight: 'medium',
    cursor: 'pointer',
    transitionProperty: 'background-color, color',
    transitionDuration: 'fast',
    transitionTimingFunction: 'hover',
    _hover: { color: 'fg' },
    '&[aria-selected="true"]': { backgroundColor: 'bg-raised', color: 'fg', $raw: { boxShadow: '0 1px 2px rgb(0 0 0 / 0.12)' } },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
    _motionReduce: { transitionProperty: 'none' },
    phone: { minHeight: 'tap', paddingInline: 1 },
  }),
  stack: css.class({ display: 'grid', minWidth: 0 }),
  panel: css.class({ gridArea: '1 / 1', minWidth: 0 }),
  textarea: css.class({
    width: '100%',
    minWidth: 0,
    boxSizing: 'border-box',
    paddingTop: 0.5,
    paddingRight: 1.5,
    paddingBottom: 1,
    paddingLeft: 1.5,
    borderWidth: '0',
    outline: 'none',
    '&:focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
    backgroundColor: 'transparent',
    color: 'fg',
    fontFamily: 'sans',
    fontSize: 'sm',
    lineHeight: 'tight',
    minHeight: '64px',
    maxHeight: '320px',
    overflowY: 'auto',
    fieldSizing: 'content',
    resize: 'none',
    phone: { fontSize: 'field' },
    '@supports not (field-sizing: content)': { resize: 'vertical' },
  }),
  textareaHidden: css.class({ opacity: 0, pointerEvents: 'none' }),
  preview: css.class({
    minWidth: 0,
    boxSizing: 'border-box',
    paddingTop: 0.5,
    paddingRight: 1.5,
    paddingBottom: 1,
    paddingLeft: 1.5,
    backgroundColor: 'bg-raised',
    color: 'fg',
    fontSize: 'sm',
    lineHeight: 'base',
    overflowWrap: 'anywhere',
    maxHeight: '320px',
    overflowY: 'auto',
    phone: { fontSize: 'field' },
  }),
  previewEmpty: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm' }),
  completion: css.class({
    boxSizing: 'border-box',
    padding: 0,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg',
    $raw: { boxShadow: '0 8px 24px rgb(0 0 0 / 0.18)' },
    fontFamily: 'sans',
    fontSize: 'sm',
    zIndex: 50,
    '&:is(:root[data-phone-nav] *)[popover]:popover-open::backdrop': { backgroundColor: 'transparent', backdropFilter: 'none' },
  }),
  completionMention: css.class({
    width: 'min(anchor-size(width), 320px)',
    maxWidth: 'anchor-size(width)',
    phone: { width: 'anchor-size(width)', maxWidth: 'anchor-size(width)' },
  }),
  completionReference: css.class({
    width: 'min(anchor-size(width), 480px)',
    maxWidth: 'anchor-size(width)',
    phone: { width: 'anchor-size(width)', maxWidth: 'anchor-size(width)' },
  }),
  completionScroll: css.class({
    boxSizing: 'border-box',
    minWidth: 0,
    maxHeight: 'var(--pr-writing-max-height, 320px)',
    padding: 0.25,
    overflowY: 'auto',
    borderRadius: 'md',
  }),
  option: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    minWidth: 0,
    minHeight: '32px',
    paddingBlock: 0.5,
    paddingInline: 0.75,
    borderRadius: 'sm',
    cursor: 'pointer',
    phone: { minHeight: 'tap' },
  }),
  optionSelected: css.class({ backgroundColor: 'accent-subtle', color: 'accent-ink', '& span': { color: 'inherit' } }),
  optionAvatar: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flex: 'none',
    width: '20px',
    height: '20px',
    borderRadius: 'full',
    backgroundColor: 'bg-muted',
    color: 'fg-muted',
    fontSize: '3xs',
    fontWeight: 'medium',
    lineHeight: 'none',
  }),
  optionLogin: css.class({ flex: 'none', fontWeight: 'semibold', color: 'fg' }),
  optionName: css.class({ flex: '0 1 auto', minWidth: 0, color: 'fg-muted', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  optionNumber: css.class({ flex: 'none', color: 'fg-muted', fontFamily: 'mono', fontSize: 'xs' }),
  optionTitle: css.class({ flex: '1 1 0', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  optionState: css.class({ flex: 'none', color: 'fg-muted', fontSize: 'xs' }),
  searching: css.class({ margin: 0, paddingBlock: 0.5, paddingInline: 0.75, color: 'fg-muted', fontSize: 'xs' }),
  srOnly: css.class({
    position: 'absolute',
    width: '1px',
    height: '1px',
    padding: 0,
    overflow: 'hidden',
    clipPath: 'inset(50%)',
    whiteSpace: 'nowrap',
    borderWidth: '0',
  }),
}

export interface WritingFieldProps {
  readonly field: ReviewField
  readonly text: string
  readonly label: string
  readonly placeholder: string
  readonly closes: boolean
  readonly choosingLines: boolean
  readonly pullRequestUrl: string
  readonly pullRequest: PullRequestTarget
  readonly links: ForgeLinks
  readonly mode: WritingMode
  readonly writing: WritingFieldState
  readonly people: ReadonlyArray<MentionSuggestion>
  readonly finalFocus: string | null
  readonly rows?: number
  readonly maxLength?: number
  readonly emptyPreview?: string
  readonly disabled?: boolean
  readonly closesWhenFilled?: boolean
}

export const WritingFieldSurface = (h: ReviewH, props: WritingFieldProps) => {
  const key = reviewFieldKey(props.field)
  const base = `${props.pullRequest.host}-${props.pullRequest.repository}-${props.pullRequest.number}-${key}`.replaceAll(/[^A-Za-z0-9_-]+/gu, '-')
  const ids = {
    writeTab: `${base}-write-tab`,
    previewTab: `${base}-preview-tab`,
    writePanel: `${base}-write-panel`,
    previewPanel: `${base}-preview-panel`,
    list: `${base}-completions`,
    option: (index: number) => `${base}-option-${index}`,
  }
  const fieldKeyboardAction = (key: string, ctrl: boolean, meta: boolean): ReviewMessage | undefined => {
    if (key === 'Enter' && (ctrl || meta)) {
      return ReviewMessage.SubmittedField({ field: props.field })
    }
    if (key === 'Escape' && props.closes) {
      return props.choosingLines
        ? ReviewMessage.CancelledChooseLines()
        : props.closesWhenFilled === true || props.text.trim() === ''
          ? ReviewMessage.ClosedField({ field: props.field })
          : undefined
    }
    return undefined
  }
  const completion = props.writing.completion
  const rows = completion === null ? [] : completionRowsOf(props.writing, completion)
  const selected = rows.length === 0 ? -1 : Math.max(0, Math.min(rows.length - 1, completion?.selected ?? 0))
  const listOpen = completion !== null && !(completion.status === 'failed' && rows.length === 0)
  const optionId = (index: number) => ids.option(index)
  const liveText = listOpen
    ? completion.status === 'searching' && rows.length === 0
      ? 'Searching…'
      : `${rows.length} ${rows.length === 1 ? 'result' : 'results'}`
    : ''
  const placement = listOpen ? writingCompletionPlacementFor(base) : null
  const side = placement?.side ?? 'below'
  const maxHeight = placement?.maxHeight ?? WRITING_COMPLETION_MAX_HEIGHT
  const tab = (which: WritingMode, id: string, panelId: string, label: string) =>
    h.button
      .key(`tab:${which}`)
      .attr('type', 'button')
      .attr('role', 'tab')
      .attr('id', id)
      .attr('aria-selected', String(props.mode === which))
      .attr('aria-controls', panelId)
      .attr('tabIndex', props.mode === which ? '0' : '-1')
      .ref(writingTabRefAt(props.field, which))
      .class(`${styles.tab} ${phoneTargets}`)
      .disabled(props.disabled === true)
      .on('click', ({ pointerType }) => reviewing(ReviewMessage.SelectedWritingMode({ field: props.field, mode: which, focusTextarea: pointerType !== '' })))
      .on(
        'keydown',
        ({ key, ctrl, meta, composing, repeat }) => {
          if (composing || repeat) {
            return undefined
          }
          if (key === 'ArrowRight' || key === 'ArrowLeft') {
            return reviewing(ReviewMessage.MovedWritingTab({ field: props.field, mode: which === 'write' ? 'preview' : 'write' }))
          }
          if (key === 'Home') {
            return reviewing(ReviewMessage.MovedWritingTab({ field: props.field, mode: 'write' }))
          }
          if (key === 'End') {
            return reviewing(ReviewMessage.MovedWritingTab({ field: props.field, mode: 'preview' }))
          }
          const action = fieldKeyboardAction(key, ctrl, meta)
          return action === undefined ? undefined : reviewing(action)
        },
        { preventDefault: true },
      )
      .children(label)
  const textarea = h.textarea
    .class(`${styles.textarea} ${props.mode === 'preview' ? styles.textareaHidden : ''}`)
    .ref(ReviewFieldRef.at(key))
    .attr('aria-label', props.label)
    .attr('data-final-focus', props.finalFocus ?? undefined)
    .attr('placeholder', props.placeholder)
    .attr('rows', String(props.rows ?? 3))
    .attr('maxlength', String(props.maxLength ?? COMMENT_MAX_LENGTH))
    .attr('aria-autocomplete', 'list')
    .attr('aria-controls', listOpen ? ids.list : undefined)
    .attr('aria-expanded', String(listOpen))
    .attr('aria-activedescendant', listOpen && selected >= 0 ? optionId(selected) : undefined)
    .attr('tabIndex', props.mode === 'preview' ? '-1' : undefined)
    .attr('aria-hidden', props.mode === 'preview' ? 'true' : undefined)
    .disabled(props.disabled === true)
    .value(props.text)
    .on('input', payload => {
      const selection = selectionOfPayload(payload)
      return reviewing(
        ReviewMessage.TypedText({
          field: props.field,
          text: payload.value,
          ...(selection ?? null),
          composing: payload.composing,
          localPeople: [...props.people],
        }),
      )
    })
    .on('compositionend', ({ value }) =>
      reviewing(
        ReviewMessage.WritingComposed({
          field: props.field,
          text: value,
          localPeople: [...props.people],
        }),
      ),
    )
    .on(
      'keydown',
      payload => {
        if (payload.composing) {
          return undefined
        }
        const listHasRows = listOpen && rows.length > 0
        const fieldAction = () => {
          const action = fieldKeyboardAction(payload.key, payload.ctrl, payload.meta)
          return action === undefined ? undefined : reviewing(action)
        }
        if (payload.key === 'Enter' && (payload.ctrl || payload.meta)) {
          return payload.repeat ? undefined : fieldAction()
        }
        if (listOpen) {
          if (payload.key === 'Escape') {
            return payload.repeat ? undefined : reviewing(ReviewMessage.WritingCompletionDismissed({ fieldKey: key }))
          }
          const noModifiers = !payload.shift && !payload.meta && !payload.ctrl && !payload.alt
          if (listHasRows && noModifiers) {
            if (payload.key === 'ArrowDown') {
              const next = (selected + 1) % rows.length
              scrollWritingOptionIntoList(ids.list, ids.option(next))
              return reviewing(ReviewMessage.WritingCompletionMoved({ fieldKey: key, delta: 1 }))
            }
            if (payload.key === 'ArrowUp') {
              const next = (selected - 1 + rows.length) % rows.length
              scrollWritingOptionIntoList(ids.list, ids.option(next))
              return reviewing(ReviewMessage.WritingCompletionMoved({ fieldKey: key, delta: -1 }))
            }
            if (payload.key === 'Enter' && !payload.repeat) {
              return reviewing(ReviewMessage.WritingCompletionChosen({ fieldKey: key, index: null }))
            }
            if (payload.key === 'Tab' && !payload.repeat) {
              return reviewing(ReviewMessage.WritingCompletionChosen({ fieldKey: key, index: null }))
            }
          }
        }
        return payload.repeat ? undefined : fieldAction()
      },
      { preventDefault: true },
    )
    .on('keyup', payload => {
      if (payload.composing) {
        return undefined
      }
      const caret = payload.selectionStart ?? payload.selectionEnd ?? props.text.length
      const selectionEnd = payload.selectionEnd ?? caret
      return reviewing(
        ReviewMessage.WritingCaretMoved({
          fieldKey: key,
          caret,
          selectionEnd,
          localPeople: [...props.people],
        }),
      )
    })
    .on('blur', () => reviewing(ReviewMessage.WritingBlurred({ fieldKey: key })))
    .on('click', () => reviewing(ReviewMessage.WritingCaretProbed({ fieldKey: key, localPeople: [...props.people] })))
    .on('focus', () => reviewing(ReviewMessage.WritingFocused({ field: props.field })))
  const previewBody =
    props.text.trim() === ''
      ? h.p.class(styles.previewEmpty).children(props.emptyPreview ?? 'Nothing to preview')
      : Markdown(h, {
          document: parseMarkdown(props.text),
          baseUrl: props.pullRequestUrl,
          pullRequest: props.pullRequest,
          imageText: { _tag: 'Unsent' },
          ...(props.field._tag === 'Summary' ? null : { onRemarkLink: (address: string) => remarkLinkMessageFor(address, props.pullRequest, props.links) }),
        })
  return h.div
    .key(`writing:${key}`)
    .class(styles.root)
    .attr('data-pr-writing-field', base)
    .attr('style', `anchor-name: --wf-${base};`)
    .children(
      h.div.class(styles.tabsRow).children(
        h.div
          .class(styles.tabs)
          .attr('role', 'tablist')
          .attr('aria-label', `${props.label} writing mode`)
          .children(tab('write', ids.writeTab, ids.writePanel, 'Write'), tab('preview', ids.previewTab, ids.previewPanel, 'Preview')),
      ),
      h.div.class(styles.stack).children(
        h.div
          .class(styles.panel)
          .attr('id', ids.writePanel)
          .attr('role', props.mode === 'write' ? 'tabpanel' : undefined)
          .attr('aria-labelledby', ids.writeTab)
          .attr('aria-hidden', props.mode === 'write' ? undefined : 'true')
          .children(textarea),
        h.div
          .class(styles.panel)
          .attr('id', ids.previewPanel)
          .attr('role', props.mode === 'preview' ? 'tabpanel' : undefined)
          .attr('aria-labelledby', ids.previewTab)
          .attr('hidden', props.mode === 'write' ? '' : undefined)
          .children(props.mode === 'preview' && h.div.class(styles.preview).attr('data-pr-writing-preview', '').children(previewBody)),
      ),
      h.p
        .class(styles.srOnly)
        .attr('role', listOpen ? 'status' : undefined)
        .attr('aria-live', 'polite')
        .attr('data-pr-writing-results', String(rows.length))
        .children(liveText),
      listOpen &&
        completion !== null &&
        h.div
          .key('completion')
          .class(`${styles.completion} ${completion.word.kind === 'mention' ? styles.completionMention : styles.completionReference}`)
          .attr('data-pr-writing-completions', completion.word.kind)
          .attr('data-pr-writing-side', side)
          .attr('data-pr-writing-max-height', String(maxHeight))
          .attr(
            'style',
            `position-anchor: --wf-${base}; inset: auto; left: anchor(left); margin: 4px 0; --pr-writing-max-height: ${maxHeight}px; ${
              side === 'above' ? 'bottom: anchor(top); top: auto;' : 'top: anchor(bottom);'
            }`,
          )
          .popover('manual', true)
          .on('mousedown', ({ x, y }) => (writingListScrollbarHit(ids.list, x, y) ? undefined : reviewing(ReviewMessage.WritingCompletionKeptFocus())), {
            preventDefault: true,
          })
          .children(
            h.div
              .class(styles.completionScroll)
              .attr('id', ids.list)
              .attr('role', 'listbox')
              .attr('aria-label', completion.word.kind === 'mention' ? 'People' : 'Issues and pull requests')
              .on('mouseenter', ({ x, y }) => (rows.length === 0 ? reviewing(ReviewMessage.WritingCompletionPointer({ fieldKey: key, x, y })) : undefined))
              .on('mousedown', ({ x, y }) => (writingListScrollbarHit(ids.list, x, y) ? undefined : reviewing(ReviewMessage.WritingCompletionKeptFocus())), {
                preventDefault: true,
              })
              .children(
                rows.map((row, index) => {
                  const option = optionId(index)
                  return h.div
                    .key(option)
                    .class(`${styles.option} ${index === selected ? styles.optionSelected : ''} ${phoneTargets}`)
                    .attr('id', option)
                    .attr('role', 'option')
                    .attr('aria-selected', String(index === selected))
                    .attr('data-pr-writing-option', row._tag === 'Mention' ? row.mention.login : String(row.reference.number))
                    .on('mousedown', () => reviewing(ReviewMessage.WritingCompletionKeptFocus()), { preventDefault: true })
                    .on('mouseenter', ({ x, y }) => reviewing(ReviewMessage.WritingCompletionHovered({ fieldKey: key, index, x, y })))
                    .on('mousemove', () => reviewing(ReviewMessage.WritingCompletionActivated({ fieldKey: key, index })))
                    .on('click', () => reviewing(ReviewMessage.WritingCompletionChosen({ fieldKey: key, index })))
                    .children(
                      row._tag === 'Mention'
                        ? [
                            h.span.class(styles.optionAvatar).attr('aria-hidden', 'true').children(row.mention.login.slice(0, 1)),
                            h.span.class(styles.optionLogin).children(row.mention.login),
                            row.mention.name !== null && row.mention.name !== '' && h.span.class(styles.optionName).children(row.mention.name),
                          ]
                        : [
                            h.span.class(styles.optionNumber).children(`#${row.reference.number}`),
                            h.span.class(styles.optionTitle).children(row.reference.title),
                            h.span
                              .class(styles.optionState)
                              .children(row.reference.state === 'open' ? 'Open' : row.reference.state === 'merged' ? 'Merged' : 'Closed'),
                          ],
                    )
                }),
                completion.status === 'searching' && h.p.class(styles.searching).attr('data-pr-writing-searching', '').children('Searching…'),
                rows.length === 0 && completion.status !== 'searching' && h.p.class(styles.searching).children('No matches'),
              ),
          ),
    )
}

const selectionOfPayload = (payload: Html.ValuePayload): { readonly selectionStart: number | null; readonly selectionEnd: number | null } | null => {
  if ('selectionStart' in payload && 'selectionEnd' in payload) {
    const start: unknown = payload.selectionStart
    const end: unknown = payload.selectionEnd
    if (typeof start === 'number' || typeof end === 'number') {
      return { selectionStart: typeof start === 'number' ? start : null, selectionEnd: typeof end === 'number' ? end : null }
    }
  }
  return null
}
