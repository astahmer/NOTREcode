/**
 * The thread composer's `@` completion as a lazy island: `thread-view.ts` draws an empty host before its form and mounts
 * this chunk there, so the page carries no part of it — not the rows, not the grammar, not the keys. The host is the one
 * thing the shell owns; this module reads the field, fills the host with the list, and reports an insertion through the
 * composer's own `UpdatedDraft`.
 *
 * The keys it takes while the list shows arrive from a capture listener, before the composer's own keydown: the list owns
 * the arrows, Enter, Tab and Escape, so a menu never sends the message it is completing.
 *
 * A lookup is slow enough to answer the wrong draft: the person types on while a read is out, and that read's rows belong
 * to a mention nobody is typing. The mount owns the generation of the list on screen and of the read it has out, so an
 * edit retires both while the rows stay on screen, marked busy and no longer a choice: an answer that comes back for an
 * earlier draft, or a tap on the retired rows, is dropped instead of painted or inserted. The list leaves only when the
 * draft asks for no mention at all — it must not flicker shut and open on every keystroke.
 *
 * Enter and Tab pressed during that wait are held for the answer, for at most `holdFor`: they complete the mention being
 * typed, so they neither send it unfinished nor take a retired row. Every other key goes to the field at once.
 */
import { Effect, Fiber, Queue, Record, Stream } from 'effect'
import { Mentions } from '@notrecode/runtime-contracts/mention-tokens'
import { popupMaxHeight } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { describeError } from '@notrecode/web-plugin/errors'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { KeyboardList } from '@notrecode/web-plugin/keyboard-list'
import { DoneCheck } from './done-check.ts'
import { KernelClient } from '@notrecode/web-plugin/client'
import { composerFieldIn } from '@notrecode/threads/web/composer-field'
import { menuPresses } from '@notrecode/threads/web/menu-presses'
import { composerRequest } from '@notrecode/web-plugin/composer-requests'
import { mentionIcon } from '@notrecode/threads/web/mention-chips'
import { bindReferences } from '@notrecode/threads/web/mention-references'
import { type CommandRun, type MentionAnswer, type MentionRow, MentionRows } from '@notrecode/threads/web/mention-rows'

/**
 * The open list: the rows for the mention being typed, the active one, what could not be listed, and whether sources are
 * still out (`loading`), so the list says it is searching instead of "No match".
 */
export interface MentionList {
  readonly query: string
  readonly rows: ReadonlyArray<MentionRow>
  readonly active: number
  readonly error: string
  readonly loading?: boolean
}

/** How long Enter or Tab waits for the rows of the draft in the field, before the list closes and leaves the draft unsent. */
const holdFor = '1 second'

/** The completion's own decisions, apart from its DOM: what a draft asks for, what a read answers, and what a key moves. */
export class MentionCompletion {
  /**
   * The draft up to the caret: what the list completes. A mention is typed where the caret is, at the start, mid-line,
   * after a line break or before other text (Slack's, Linear's and DSH's Lexical composer read the text before the caret,
   * as the terminal composer does).
   */
  static readonly typing = (input: { readonly value: string; readonly caret: number }): string => input.value.slice(0, input.caret)

  /**
   * The field after a pick: `head` (the draft up to the caret, its mention replaced by the token) followed by what stood
   * after the caret, and the caret right after the inserted token's space. A space already after the caret stands for the
   * token's own, so a pick never leaves two.
   */
  static readonly placed = (input: { readonly value: string; readonly caret: number; readonly head: string }) => {
    const rest = input.value.slice(input.caret)
    const kept = input.head.endsWith(' ') && rest.startsWith(' ') ? rest.slice(1) : rest
    return { value: `${input.head}${kept}`, caret: input.head.length }
  }

  /**
   * The list a draft asks for: the mention being typed (`see @src/ma` → `src/ma`), or `null` when the draft ends in no
   * mention — a space after a complete token, or text that mentions nothing.
   */
  static readonly asked = (draft: string): string | null => MentionRows.queryOf(draft)

  /**
   * The list a read answers with, or `null` when the answer no longer speaks for the draft: `draft` is the field's value
   * when the answer lands, so a read that started before the person typed on does not paint over what they type, and a
   * read that says the draft holds no mention closes it.
   */
  static readonly arrived = (input: { readonly draft: string; readonly answer: MentionAnswer; readonly browse?: boolean }): MentionList | null => {
    const { query, rows, error } = input.answer
    // The `+` menu answers for no draft: it stays the list until the person types a mention or a slash of their own.
    if (query === null || (input.browse === true ? query !== '+' : MentionCompletion.asked(input.draft) !== query)) return null
    return { query, rows, active: 0, error, loading: input.answer.loading === true }
  }

  /**
   * The list a typed `@` shows before any source answered: open at once, saying it searches (Slack, Linear and DSH open
   * their menu on the keystroke), or `null` when the draft asks for no mention.
   */
  static readonly opening = (draft: string): MentionList | null => {
    const query = MentionCompletion.asked(draft)
    return query === null ? null : { query, rows: [], active: 0, error: '', loading: true }
  }

  /**
   * The list after a later source answered for the same draft: a row the keys moved to stays the active one, and a list
   * nobody moved keeps its first row active, whichever source that row came from. `shown: null` is a list that answered
   * an earlier draft, whose keys mean nothing for this one.
   */
  static readonly refilled = (input: { readonly shown: MentionList | null; readonly next: MentionList }): MentionList => {
    const shown = input.shown
    if (shown === null || shown.active === 0) return input.next
    const kept = shown.rows[shown.active]?.key
    const index = input.next.rows.findIndex(row => row.key === kept)
    return index === -1 ? input.next : { ...input.next, active: index }
  }

  /**
   * Whether the rows an edit left on screen stay through this answer: a quick source that matched nothing while others are
   * still out would swap them for "Searching…", and the list would shrink and grow back as the slower ones answer. The
   * last answer always replaces them, so a draft nothing matches still ends on "No match".
   */
  static readonly keeps = (input: { readonly shown: MentionList | null; readonly busy: boolean; readonly next: MentionList }): boolean =>
    input.busy && (input.shown?.rows.length ?? 0) > 0 && input.next.loading === true && input.next.rows.length === 0

  /** Whether no row on screen answers the draft in the field yet: the rows are an earlier draft's, or none has arrived. */
  static readonly awaits = (input: { readonly list: MentionList; readonly busy: boolean }): boolean =>
    input.busy || (input.list.loading === true && input.list.rows.length === 0)

  /**
   * What a held Enter or Tab does with the list that answered: it waits for the last source, whose row can still rank
   * first, then takes the first row. A list with no match has nothing to complete, so the key is the field's own again;
   * a list that could not be read closes and leaves the draft as it is.
   */
  static readonly settled = (list: MentionList): 'wait' | 'take' | 'pass' | 'leave' => {
    if (list.loading === true) return 'wait'
    if (list.rows.length > 0) return 'take'
    return list.error === '' ? 'pass' : 'leave'
  }

  /** The active row after `delta` arrows, kept inside the list so it never names a row that is not there. */
  static readonly moved = (input: { readonly active: number; readonly count: number; readonly delta: number }): number =>
    Math.max(0, Math.min(input.active + input.delta, Math.max(input.count - 1, 0)))

  /**
   * The draft a pick produces for a named row, or `null` when the list no longer holds that row: a tap is bound to the row
   * it landed on, so a list that changed under the finger never inserts the row the next one put at that position.
   */
  static readonly chosen = (input: { readonly draft: string; readonly list: MentionList; readonly key: string }): string | null => {
    const row = input.list.rows.find(candidate => candidate.key === input.key)
    return row === undefined ? null : MentionRows.insert({ draft: input.draft, kind: row.kind, token: row.token, target: row.target })
  }

  /** The draft a pick of the list's `index`-th row produces — the keyboard path, which acts on the row it moved to. */
  static readonly picked = (input: { readonly draft: string; readonly list: MentionList; readonly index: number }): string | null => {
    const row = input.list.rows[input.index]
    return row === undefined ? null : MentionCompletion.chosen({ draft: input.draft, list: input.list, key: row.key })
  }
}

const styles = {
  /**
   * The list floats over the page above the composer card, as wide as it (DSH's menus), anchored by `place()` from the
   * card's own box, or above the `+` that opened it: fixed, so no pane that scrolls or clips moves it, opaque, so the timeline never reads through the
   * rows, and scrollable within the room the visible viewport leaves above the keyboard.
   */
  menu: css.class({
    position: 'fixed',
    zIndex: 30,
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    gap: 'px',
    padding: 0.5,
    overflowY: 'auto',
    overscrollBehavior: 'contain',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    boxShadow: 'popover',
  }),
  /** The `+` menu's filter (Raycast's and Linear's command menus) and its search glyph: pinned above the rows while they scroll. */
  filterBox: css.class({ position: 'sticky', top: 0, zIndex: 1, flex: 'none', marginBottom: 0.5, backgroundColor: 'bg-raised', color: 'fg-subtle' }),
  filterIcon: css.class({ position: 'absolute', top: 0, bottom: 0, left: '10px', display: 'flex', alignItems: 'center', pointerEvents: 'none' }),
  filter: css.class({
    boxSizing: 'border-box',
    width: '100%',
    height: '32px',
    paddingBlock: 0,
    paddingRight: 1.25,
    paddingLeft: 4,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'md',
    appearance: 'none',
    outline: 'none',
    _focusVisible: { borderColor: 'field-edge' },
    phone: { height: '44px' },
  }),
  group: css.class({ margin: 0, paddingInline: 1.25, paddingTop: 1, paddingBottom: 0.5, color: 'fg-muted', fontSize: 'sm' }),
  hint: css.class({ margin: 0, paddingInline: 1.25, paddingBottom: 0.5, color: 'fg-subtle', fontSize: 'xs' }),
  // DSH's row: one line, an icon, the name, then the muted handle and caption cut with an ellipsis.
  row: css.class({
    display: 'flex',
    flex: 'none',
    alignItems: 'center',
    gap: 1.25,
    minWidth: 0,
    minHeight: '34px',
    paddingInline: 1.25,
    border: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'md',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    '&[data-active="true"]': { backgroundColor: 'bg-hover' },
    // A row is a touch target wherever the finger is, not only on a phone-width viewport.
    touch: { minHeight: '44px' },
    phone: { minHeight: '44px' },
  }),
  icon: css.class({ flex: 'none', color: 'fg-muted' }),
  // An agent with no glyph: its initial in a 16 px tile, as the Agents panel draws it.
  letter: css.class({
    display: 'inline-grid',
    placeItems: 'center',
    width: '16px',
    height: '16px',
    borderRadius: 'xs',
    backgroundColor: 'bg-active',
    fontSize: '2xs',
    fontWeight: 'semibold',
  }),
  label: css.class({ flex: 'none', maxWidth: '60%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  handle: css.class({ flex: 'none', color: 'fg-muted', whiteSpace: 'nowrap' }),
  detail: css.class({ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'fg-muted', fontSize: 'sm' }),
  step: css.class({ flex: 'none', marginLeft: 'auto', color: 'fg-subtle' }),
  empty: css.class({ margin: 0, paddingInline: 1.25, paddingBlock: 0.75, color: 'fg-subtle', fontSize: 'sm' }),
}

/** DSH's line under the `@` list's shared head: the prefixes that narrow it to one kind. */
const narrowHint = 'Narrow it: @t: threads, @f: files, @p: projects, @agent: agents, @skill: skills, @b: backlog items'

const paragraph = (text: string, className: string) => {
  const node = document.createElement('p')
  node.className = className
  node.textContent = text
  return node
}

/** One row's button: what it draws, the kind it offers and whether the list is on it. */
const rowButton = (input: { readonly id: string; readonly row: MentionRow; readonly active: boolean; readonly pick: () => void }) => {
  const button = document.createElement('button')
  button.type = 'button'
  button.id = input.id
  button.className = styles.row
  button.dataset.mention = input.row.kind
  button.dataset['icon'] = input.row.icon
  button.dataset['target'] = input.row.target
  button.dataset.active = input.active ? 'true' : 'false'
  button.setAttribute('role', 'option')
  button.setAttribute('aria-selected', String(input.active))
  const icon = document.createElement('span')
  icon.className = input.row.icon === 'letter' ? `${styles.letter} ${styles.icon}` : `${mentionIcon(input.row.icon)} ${styles.icon}`
  if (input.row.icon === 'letter') icon.textContent = input.row.label.trim().charAt(0).toUpperCase()
  icon.setAttribute('aria-hidden', 'true')
  const label = document.createElement('span')
  label.className = styles.label
  label.textContent = input.row.label
  const handle = document.createElement('span')
  handle.className = styles.handle
  handle.textContent = input.row.handle
  const detail = document.createElement('span')
  detail.className = styles.detail
  detail.textContent = input.row.detail
  button.dataset['tip'] = [input.row.label, input.row.handle, input.row.detail].filter(part => part !== '').join(' · ')
  // A folder is stepped into: DSH's › at the row's end says the pick opens it rather than inserting it.
  const step = document.createElement('span')
  step.className = `${iconMasks.chevron} ${styles.step}`
  step.setAttribute('aria-hidden', 'true')
  button.append(
    icon,
    label,
    ...(input.row.handle === '' ? [] : [handle]),
    ...(input.row.detail === '' ? [] : [detail]),
    ...(input.row.kind === 'folder' ? [step] : []),
  )
  button.addEventListener('click', input.pick)
  return button
}

/** A row's id, which the field names as its `aria-activedescendant` while the keys are on it. */
const rowId = (listId: string, index: number) => `${listId}-row-${index}`

/**
 * The field is the list's combobox (WAI-ARIA's editable combobox with list autocomplete, as GitHub's and Slack's mention
 * fields): it says whether the list shows, which list, and the row the arrows are on, so a screen reader follows them.
 */
const announce = (field: Element, list: { readonly id: string; readonly active: number } | null) => {
  field.setAttribute('aria-expanded', String(list !== null))
  if (list === null) {
    field.removeAttribute('aria-controls')
    field.removeAttribute('aria-activedescendant')
    return
  }
  field.setAttribute('aria-controls', list.id)
  if (list.active < 0) field.removeAttribute('aria-activedescendant')
  else field.setAttribute('aria-activedescendant', rowId(list.id, list.active))
}

/** What the list draws for a state: one group head per kind, a row per offer, and the notes a read left behind. */
const drawn = (state: MentionList, pick: (key: string) => void, listId: string): ReadonlyArray<Node> => {
  const built: Array<Node> = []
  let group = ''
  for (const [index, row] of state.rows.entries()) {
    if (row.group !== group) {
      group = row.group
      built.push(paragraph(row.group, styles.group))
      if (row.group === 'Threads and files' && Mentions.typedKind(state.query) === null) built.push(paragraph(narrowHint, styles.hint))
    }
    built.push(rowButton({ id: rowId(listId, index), row, active: index === state.active, pick: () => pick(row.key) }))
  }
  if (state.loading === true) built.push(paragraph('Searching…', styles.empty))
  else if (state.rows.length === 0 && state.error === '') built.push(paragraph('No match', styles.empty))
  if (state.error !== '') {
    const failure = paragraph(state.error, styles.empty)
    failure.setAttribute('role', 'alert')
    built.push(failure)
  }
  return built
}

/**
 * What the field, the keys and a tap report while the list is open. A read answers on its own fiber, so it names the
 * list generation it was started for: the mount drops every answer and every pick of a generation it has left behind.
 */
type OpenEvent =
  | { readonly _tag: 'Drafted' }
  | { readonly _tag: 'Keyed'; readonly key: string }
  | { readonly _tag: 'Picked'; readonly row: string; readonly generation: number }
  | { readonly _tag: 'Closed' }
  /** A held key waited `holdFor` for the rows of this generation. */
  | { readonly _tag: 'Overdue'; readonly generation: number }
  /** The composer's `+`: every command and skill, for no draft of the person's own. */
  | { readonly _tag: 'Browse' }
  /** The `+` menu's filter changed: the commands and skills are ranked against it. */
  | { readonly _tag: 'Filtered' }
  /** A command row's operation failed once the list had closed: the list comes back to say why. */
  | { readonly _tag: 'RunFailed'; readonly error: string }
  | {
      readonly _tag: 'Answered'
      readonly generation: number
      readonly threadId: string
      readonly answer: MentionAnswer
    }

export interface Host {
  /** The empty host the composer draws before its form: the list hangs here while a mention is open. */
  readonly element: Element
}

/**
 * Binds the composer's field to its list for as long as the host stays mounted: the draft opens, filters and closes the
 * list, the keys move it or take a row, and a pick writes the token into the field. The host carries the panel's ids and
 * thread (`data-menu-id`, `data-thread`), so a thread switch needs no remount.
 *
 * A pick reports the new draft as a real `input` event on the field, the same one typing produces: the composer records
 * the draft on that path alone, so a pick cannot land after the send it raced and put the sent token back in the field.
 * Nothing here talks to the page: the mount sends no message at all.
 */
export const compose = (host: Host) =>
  Stream.callback<never, never, KernelClient>(() =>
    Effect.gen(function* () {
      const column = host.element.parentElement
      const form = column?.querySelector('form') ?? null
      const field = form === null ? null : composerFieldIn(form)
      if (!(host.element instanceof HTMLElement) || form === null || field === null) return yield* Effect.never
      const mode = host.element
      const events = yield* Queue.unbounded<OpenEvent>()
      const menu = document.createElement('div')
      menu.id = mode.dataset.menuId ?? 'mentions'
      menu.className = styles.menu
      menu.setAttribute('role', 'listbox')
      menu.setAttribute('aria-label', 'Mentions and commands')
      /** The `+` menu's combobox: it takes the keys while the menu answers no draft of the field's. */
      const filter = document.createElement('input')
      filter.type = 'text'
      filter.className = styles.filter
      filter.setAttribute('role', 'combobox')
      filter.setAttribute('aria-autocomplete', 'list')
      filter.setAttribute('aria-label', 'Filter commands and skills')
      filter.autocomplete = 'off'
      filter.spellcheck = false
      const filterIcon = document.createElement('span')
      filterIcon.className = styles.filterIcon
      filterIcon.setAttribute('aria-hidden', 'true')
      const glyph = document.createElement('span')
      glyph.className = iconMasks.search
      filterIcon.append(glyph)
      const filterBox = document.createElement('div')
      filterBox.className = styles.filterBox
      filterBox.dataset['part'] = 'filter'
      filterBox.append(filterIcon, filter)
      /**
       * The list generation: bumped by every edit and every close, so an answer or a tap that belongs to an earlier list
       * is recognised and dropped. A tap names the generation of the rows it landed on, never a position in a later list.
       */
      let generation = 0
      const pick = (rowsGeneration: number) => (key: string) => Queue.offerUnsafe(events, { _tag: 'Picked', row: key, generation: rowsGeneration })
      /** The list as the page shows it: `null` while it is closed, which is also what the keys consult. */
      let list: MentionList | null = null
      /**
       * Whether the rows on screen answer an earlier draft: the read they asked for is out, so the next answer replaces
       * them and no key acts on them in the meantime.
       */
      let busy = false
      /**
       * The draft the rows on screen, or the read they have out, speaks for. The events arrive in a queue, so an `input`
       * can still be waiting when its own answer lands: that draft is already answered, and reporting it again would mark
       * the fresh list busy and take the rows away for a second.
       */
      let speaking: string | null = null
      /** The read the draft has out: an edit interrupts it rather than waiting for an answer nobody is left to want. */
      let lookup: Fiber.Fiber<void> | null = null
      /** Enter or Tab, waiting for the rows of the generation it was pressed in: an edit or a close leaves it behind. */
      let held: { readonly key: string; readonly generation: number } | null = null
      const holding = () => held?.generation === generation
      const shown = (): MentionList | null => list

      /**
       * Puts the list above the field, inside what the person can see. The list is a fixed layer of the page, not a child
       * of the composer: a pane that scrolls or clips and a phone keyboard that shrinks the visible viewport both leave it
       * alone, and the rows scroll within the room above the field instead of running under the keyboard.
       */
      /** The `+` menu hangs from its `+` (owner 2026-12-19), a typed `@` or `/` from the card. */
      const anchorTop = () => {
        const opener = browse ? document.querySelector(`[aria-controls="${CSS.escape(menu.id)}"]`) : null
        return (opener ?? form.closest('[data-part="composer-card"]') ?? form).getBoundingClientRect().top
      }
      const place = () => {
        const view = globalThis.visualViewport
        const visibleTop = view?.offsetTop ?? 0
        const visibleHeight = view?.height ?? globalThis.innerHeight
        // DSH's menus sit on the composer card, as wide as it: the card's box (field and bar), not the field's, anchors
        // the list. A composer drawn outside a card falls back to its form.
        const cardBox = (form.closest('[data-part="composer-card"]') ?? form).getBoundingClientRect()
        const bottom = anchorTop()
        const gap = 4
        menu.style.width = `${Math.min(cardBox.width, globalThis.innerWidth - gap * 4)}px`
        menu.style.left = `${Math.max(cardBox.left, gap * 2)}px`
        menu.style.maxHeight = `${popupMaxHeight({ room: Math.min(bottom - visibleTop - gap, visibleHeight - gap * 4), viewport: visibleHeight })}px`
        menu.style.top = `${Math.max(visibleTop, bottom - menu.offsetHeight - gap)}px`
      }

      /**
       * The card moves without the viewport changing (the page above it finishes loading, the dock grows): while the list
       * shows, each frame checks the card's place and moves the list with it.
       */
      let lastTop = Number.NaN
      const follow = () => {
        if (!menu.isConnected) return
        const top = anchorTop()
        if (top !== lastTop) {
          lastTop = top
          place()
        }
        globalThis.requestAnimationFrame(follow)
      }

      const paint = (next: MentionList | null, rowsGeneration: number) => {
        busy = false
        if (next === null) {
          menu.remove()
          // Out with the list, so the next opening puts the filter back in and focuses it.
          filterBox.remove()
          announce(field, null)
          announce(filter, null)
          return
        }
        // Sources still out make the list busy too: a screen reader, and a test, learn when it holds every answer.
        menu.setAttribute('aria-busy', next.loading === true ? 'true' : 'false')
        // The filter stays the same node while its rows change: taking it out would drop its focus and caret.
        for (const child of menu.querySelectorAll(':scope > :not([data-part="filter"])')) child.remove()
        const filtering = browse && filterBox.parentNode !== menu
        if (filtering) menu.prepend(filterBox)
        if (!browse) filterBox.remove()
        menu.append(...drawn(next, pick(rowsGeneration), menu.id))
        announce(browse ? filter : field, { id: menu.id, active: next.rows.length === 0 ? -1 : next.active })
        if (!menu.isConnected) {
          globalThis.document.body.append(menu)
          follow()
        }
        if (filtering) filter.focus()
        place()
        KeyboardList.reveal(menu.querySelector('[data-active="true"]'))
      }
      const onInput = () => Queue.offerUnsafe(events, { _tag: 'Drafted' })
      /** A caret moved by a click or an arrow leaves the mention it was in, or lands in another: the list follows it. */
      const onCaret = () => {
        if (globalThis.document.activeElement === field) onInput()
      }
      /** The draft up to the caret: the mention the list completes, wherever in the message it is typed. */
      const typed = () => MentionCompletion.typing({ value: field.value, caret: field.selectionEnd })
      const onClosed = () => Queue.offerUnsafe(events, { _tag: 'Closed' })
      const onKey = (event: KeyboardEvent) => {
        const current = shown()
        if (current === null || (event.target !== field && event.target !== filter) || event.isComposing) return
        const plain = !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey
        // The rows a pending read left on screen answer an earlier draft: Escape dismisses them, Enter and Tab wait for
        // the rows that replace them, and every other key falls through to the field.
        if (busy && event.key !== 'Escape' && !(plain && (event.key === 'Enter' || event.key === 'Tab'))) return
        const owns =
          event.key === 'ArrowDown' ||
          event.key === 'ArrowUp' ||
          event.key === 'Escape' ||
          // An unread list has no row to take: Enter closes it, and the next Enter is the field's.
          (event.key === 'Enter' && plain && MentionCompletion.settled(current) === 'leave') ||
          // While the sources are out, Enter and Tab wait on the rows rather than send the draft the list is completing.
          ((busy || current.rows.length > 0 || current.loading === true) && ((event.key === 'Enter' && plain) || event.key === 'Tab'))
        if (!owns) return
        event.preventDefault()
        event.stopPropagation()
        Queue.offerUnsafe(events, { _tag: 'Keyed', key: event.key })
      }

      const onViewport = () => place()
      /** A tap on a row keeps the caret where it is, in the field or the `+` menu's filter: a row is a choice, not a place to type. */
      const onPointer = (event: PointerEvent) => {
        if (event.target !== filter) event.preventDefault()
      }
      /** A press anywhere but the list and its field closes the list, as a popover does (owner round 9). */
      const onOutside = (event: PointerEvent) => {
        if (shown() === null || !(event.target instanceof Node) || menu.contains(event.target) || field.contains(event.target)) return
        onClosed()
      }

      // The picked references, drawn in the field as DSH draws them.
      yield* bindReferences({ field }).pipe(Effect.forkScoped)

      field.addEventListener('input', onInput)
      const onFilter = () => Queue.offerUnsafe(events, { _tag: 'Filtered' })
      filter.addEventListener('input', onFilter)
      // The chunk loads after the field draws: a draft typed (or filled) before this listener existed is read now.
      if (field.value !== '') onInput()
      globalThis.document.addEventListener('selectionchange', onCaret)
      form.addEventListener('submit', onClosed)
      globalThis.document.addEventListener('keydown', onKey, true)
      menu.addEventListener('pointerdown', onPointer)
      globalThis.document.addEventListener('pointerdown', onOutside, true)
      globalThis.addEventListener('resize', onViewport)
      globalThis.addEventListener('scroll', onViewport, true)
      globalThis.visualViewport?.addEventListener('resize', onViewport)
      globalThis.visualViewport?.addEventListener('scroll', onViewport)
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          field.removeEventListener('input', onInput)
          filter.removeEventListener('input', onFilter)
          globalThis.document.removeEventListener('selectionchange', onCaret)
          form.removeEventListener('submit', onClosed)
          globalThis.document.removeEventListener('keydown', onKey, true)
          globalThis.document.removeEventListener('pointerdown', onOutside, true)
          globalThis.removeEventListener('resize', onViewport)
          globalThis.removeEventListener('scroll', onViewport, true)
          globalThis.visualViewport?.removeEventListener('resize', onViewport)
          globalThis.visualViewport?.removeEventListener('scroll', onViewport)
          menu.remove()
        }),
      )

      /** The rows the draft's mention asks for: the same sources every other view reads, on the page's one connection. */
      const read = (draft: string, browse: boolean) =>
        MentionRows.load({
          draft,
          project: mode.closest('[data-thread-panel]')?.querySelector<HTMLElement>('[data-project-chip]')?.dataset.projectChip,
          threadId: mode.dataset.thread ?? '',
          browse,
          filter: browse ? filter.value : '',
        })
      /** Whether the list on screen is the `+` menu's, which answers no draft. */
      let browse = false

      // The `+` beside this composer opens its list: requests name the menu by its host's id, which the pane's focus changes.
      const named = (menuId: string) => {
        if (menu.id === menuId) return
        menu.id = menuId
        if (list !== null && !busy) paint(list, generation)
      }
      yield* menuPresses(mode, named).pipe(
        Stream.runForEach(() => Effect.sync(() => Queue.offerUnsafe(events, { _tag: 'Browse' }))),
        Effect.forkScoped,
      )

      /**
       * A command row's run: a page command goes to the shell as a palette row's does; an operation runs on the focused
       * thread (`{threadId}` in its input) on its own fiber, and a refusal brings the list back to say why.
       */
      const runCommand = (run: CommandRun) => {
        if (run._tag === 'Page') return Effect.sync(() => composerRequest({ _tag: 'RunPage', command: { id: run.command, input: run.input } }))
        const threadId = mode.dataset.thread ?? ''
        const input = Record.map(run.input, value => (value === '{threadId}' ? threadId : value))
        return Effect.gen(function* () {
          if (run.operation === 'threads.mark' && input.done === true && !(yield* DoneCheck.confirm([threadId]))) return
          yield* KernelClient.use(client => client.invokeById(run.operation, input))
          composerRequest({ _tag: 'Ran', threadId, operation: run.operation })
        }).pipe(
          Effect.catch(error => Queue.offer(events, { _tag: 'RunFailed', error: describeError(error) })),
          Effect.asVoid,
          Effect.forkScoped,
          Effect.asVoid,
        )
      }

      /**
       * Writes a picked token into the field at the caret, keeps what followed it, and closes the list. The new draft is
       * reported as a real `input` event, the same one typing produces: the composer records the draft on that path alone,
       * so a pick cannot land after the send it raced and put the sent token back in the field.
       */
      const take = (head: string) => {
        const placed = MentionCompletion.placed({ value: field.value, caret: field.selectionEnd, head })
        field.focus()
        field.placeDraft(placed)
        field.dispatchEvent(new Event('input', { bubbles: true }))
        close()
      }

      /** Closes the list and retires its generation: no read still out, and no tap already queued, may answer for it. */
      const close = () => {
        generation += 1
        list = null
        speaking = null
        const filtering = globalThis.document.activeElement === filter
        browse = false
        paint(null, generation)
        filter.value = ''
        if (filtering) field.focus()
      }

      /** A picked row: a command runs and leaves the draft without its `/query`; any other row writes its token. */
      const chose = (row: MentionRow | undefined, value: string | null) =>
        Effect.gen(function* () {
          if (row === undefined || value === null) return
          take(value)
          if (row.run !== null) yield* runCommand(row.run)
        })

      while (true) {
        const event = yield* Queue.take(events)
        if (event._tag === 'Closed' || (event._tag === 'Keyed' && event.key === 'Escape')) {
          // A submit or a dismissal ends the list the person was working in, so the read it has out is of no use either.
          if (lookup !== null) yield* Fiber.interrupt(lookup)
          lookup = null
          close()
          continue
        }
        if (event._tag === 'Answered') {
          // A read answers for the generation it was started for and the thread it read: a draft that moved on, or a
          // thread the person switched to, is a list this answer cannot speak for.
          if (event.generation !== generation || event.threadId !== (mode.dataset.thread ?? '')) continue
          const next = MentionCompletion.arrived({ draft: typed(), answer: event.answer, browse })
          if (next === null) {
            // The person typed on and that edit is still in the queue: it asks again, and its own answer replaces the
            // rows. Closing here would reopen the list empty one event later. Only a draft with no mention closes it.
            if (browse || MentionCompletion.asked(typed()) === null) close()
            // The dropped answer spoke for this draft: a field that comes back to it asks again.
            else speaking = null
            continue
          }
          // The rows stay busy: no key acts on them, and a held Enter or Tab still waits for the answer that replaces them.
          if (MentionCompletion.keeps({ shown: list, busy, next })) continue
          list = MentionCompletion.refilled({ shown: busy ? null : list, next })
          speaking = typed()
          paint(list, generation)
          if (held === null || held.generation !== generation) continue
          const act = MentionCompletion.settled(list)
          if (act === 'wait') continue
          const { key } = held
          held = null
          if (act === 'take') yield* chose(list.rows[list.active], MentionCompletion.picked({ draft: typed(), list, index: list.active }))
          else if (act === 'leave') close()
          else if (key === 'Enter' && !browse) {
            close()
            field.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
          }
          continue
        }
        if (event._tag === 'Overdue') {
          if (held === null || held.generation !== event.generation || event.generation !== generation) continue
          if (lookup !== null) yield* Fiber.interrupt(lookup)
          lookup = null
          close()
          continue
        }
        if (event._tag === 'Picked') {
          // A tap takes the row it landed on, and only from the list it landed on: a list the next draft replaced inserts
          // nothing, instead of handing the row of its own that moved into that position.
          if (event.generation !== generation || list === null) continue
          yield* chose(
            list.rows.find(row => row.key === event.row),
            MentionCompletion.chosen({ draft: typed(), list, key: event.row }),
          )
          continue
        }
        if (event._tag === 'Keyed') {
          if (list === null) continue
          // oxlint-disable-next-line antislop/no-passthrough-variable -- a narrowing snapshot: the branch below reassigns `list`
          const current: MentionList = list
          if (MentionCompletion.awaits({ list: current, busy })) {
            if ((event.key !== 'Enter' && event.key !== 'Tab') || holding()) continue
            held = { key: event.key, generation }
            yield* Queue.offer(events, { _tag: 'Overdue', generation }).pipe(Effect.delay(holdFor), Effect.forkScoped)
            continue
          }
          if (event.key !== 'Enter' && event.key !== 'Tab') {
            const active = MentionCompletion.moved({ active: current.active, count: current.rows.length, delta: event.key === 'ArrowDown' ? 1 : -1 })
            list = { ...current, active }
            paint(list, generation)
            continue
          }
          if (MentionCompletion.settled(current) === 'leave') {
            close()
            continue
          }
          yield* chose(current.rows[current.active], MentionCompletion.picked({ draft: typed(), list: current, index: current.active }))
          continue
        }
        if (event._tag === 'RunFailed') {
          generation += 1
          list = { query: '', rows: [], active: 0, error: event.error }
          paint(list, generation)
          continue
        }
        if (event._tag === 'Browse') {
          if (lookup !== null) yield* Fiber.interrupt(lookup)
          generation += 1
          browse = true
          filter.value = ''
          speaking = typed()
          const threadId = mode.dataset.thread ?? ''
          // oxlint-disable-next-line antislop/no-passthrough-variable -- a required snapshot: the answer names the generation the read started in
          const answered = generation
          lookup = yield* read(speaking, true).pipe(
            Stream.runForEach(answer => Queue.offer(events, { _tag: 'Answered' as const, generation: answered, threadId, answer })),
            Effect.forkScoped,
          )
          continue
        }
        if (event._tag === 'Filtered') {
          if (!browse) continue
          if (lookup !== null) yield* Fiber.interrupt(lookup)
          generation += 1
          busy = true
          menu.setAttribute('aria-busy', 'true')
          const threadId = mode.dataset.thread ?? ''
          // oxlint-disable-next-line antislop/no-passthrough-variable -- a required snapshot: the answer names the generation the read started in
          const answered = generation
          lookup = yield* read(speaking ?? '', true).pipe(
            Stream.runForEach(answer => Queue.offer(events, { _tag: 'Answered' as const, generation: answered, threadId, answer })),
            Effect.forkScoped,
          )
          continue
        }
        // Drafted: the field holds a draft no read has answered yet, so the read still out is interrupted and its rows
        // are retired by the generation bump — a tap on them inserts nothing. Those rows stay on screen, marked busy, for
        // as long as the draft still asks for a mention: the list must not flicker shut and open on every keystroke.
        const draft = typed()
        if (draft === speaking) continue
        // Typing leaves the `+` menu: the draft decides again whether a mention or a slash is asked for.
        browse = false
        if (lookup !== null) yield* Fiber.interrupt(lookup)
        lookup = null
        if (MentionCompletion.asked(draft) === null) {
          close()
          continue
        }
        generation += 1
        speaking = draft
        if (list === null) {
          // The `@` opens the list on its keystroke, saying it searches until the first source answers.
          list = MentionCompletion.opening(draft)
          paint(list, generation)
        } else {
          busy = true
          menu.setAttribute('aria-busy', 'true')
          place()
        }
        const threadId = mode.dataset.thread ?? ''
        // oxlint-disable-next-line antislop/no-passthrough-variable -- a required snapshot: the answer names the generation the read started in, not the one the field is in when it lands
        const answered = generation
        lookup = yield* read(draft, false).pipe(
          Stream.runForEach(answer => Queue.offer(events, { _tag: 'Answered' as const, generation: answered, threadId, answer })),
          Effect.forkScoped,
        )
      }
    }),
  )
