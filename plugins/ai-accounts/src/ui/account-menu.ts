import type { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { headerChip } from '@notrecode/web-plugin/header-chip'
import { iconMasks } from '@notrecode/web-plugin/icons'
import type { MenuParts } from '@notrecode/web-plugin/menu'

export interface AccountMenuEntry {
  readonly value: string
  readonly label: string
  readonly icon: keyof typeof iconMasks
  readonly disabled?: boolean
  readonly note?: string
}

/** Where the menu opens: a row of the AI accounts list, the open account's header, or a card of the usage popover. */
type Place = 'row' | 'header' | 'card'

const styles = {
  menuIcon: css.class({ flex: 'none', color: 'fg-muted' }),
  column: css.class({ display: 'flex', flexDirection: 'column', minWidth: 0 }),
  note: css.class({ fontSize: '2xs', color: 'fg-muted' }),
}

interface AccountMenuPosition {
  readonly place: Place
  readonly checking: boolean
  readonly launchCommand?: string | null | undefined
  readonly profileDir?: string | null | undefined
  /** The account's position among the accounts of its kind, and how many there are (`row` only). */
  readonly at?: number | undefined
  readonly count?: number | undefined
  /** Whether a card may change places with a neighbour of its group, `earlier` and `later` (`card` only). */
  readonly earlier?: boolean | undefined
  readonly later?: boolean | undefined
}

/**
 * The entries an account's menu offers at a place. `row` and `card` both move the account (`earlier`/`later`), with
 * different words because they change different things: the row's `Move earlier` changes the routing order
 * (`accounts.move`, which account a turn runs on), while the card's `Move earlier in this list` changes only the
 * order the bar and the popover draw (`web.statusChips`). `header` refreshes its model catalog instead.
 */
const entries = (position: AccountMenuPosition): ReadonlyArray<AccountMenuEntry> => {
  const at = position.at ?? -1
  const count = position.count ?? 0
  const list: Array<AccountMenuEntry> = [
    { value: 'rename', label: 'Rename account', icon: 'pencil' },
    { value: 'check', label: position.checking ? 'Checking…' : 'Check again', icon: 'refresh', disabled: position.checking },
    { value: 'usage', label: 'Show usage', icon: 'chart' },
  ]
  if (position.launchCommand) list.push({ value: 'copy-command', label: 'Copy CLI command', icon: 'terminal' })
  if (position.profileDir) list.push({ value: 'copy-folder', label: 'Copy folder path', icon: 'folder' })
  if (position.place === 'header') list.push({ value: 'catalog', label: 'Refresh model catalog', icon: 'model' })
  if (position.place === 'row') {
    list.push({ value: 'earlier', label: 'Move earlier', icon: 'arrowUp', disabled: at <= 0 })
    list.push({ value: 'later', label: 'Move later', icon: 'arrowDown', disabled: at === -1 || at >= count - 1 })
  }
  if (position.place === 'card') {
    list.push({ value: 'earlier', label: 'Move earlier in this list', icon: 'arrowUp', disabled: position.earlier !== true })
    list.push({ value: 'later', label: 'Move later in this list', icon: 'arrowDown', disabled: position.later !== true })
  }
  list.push({ value: 'remove', label: 'Remove profile…', icon: 'trash' })

  return list
}

const rows = <M>(h: Html.H<M>, parts: MenuParts, entries: ReadonlyArray<AccountMenuEntry>) =>
  entries.map(entry =>
    parts
      .item({ element: h.div, value: entry.value })
      .class(headerChip.entry)
      .attr('data-menu-item', entry.value)
      .attr('aria-disabled', entry.disabled === true ? 'true' : undefined)
      .children(
        h.span.class(iconMasks[entry.icon], styles.menuIcon).attr('data-menu-icon', entry.icon).attr('aria-hidden', 'true'),
        ...(entry.note === undefined
          ? [entry.label]
          : [
              h.span.class(styles.column).children(h.span.children(entry.label), h.span.class(styles.note).attr('data-part', 'menu-note').children(entry.note)),
            ]),
      ),
  )

interface CopyChoice {
  readonly value: string
  readonly launchCommand?: string | null | undefined
  readonly profileDir?: string | null | undefined
  readonly host: string
}

const copyOf = (choice: CopyChoice): { readonly text: string; readonly notice: string } | null => {
  if (choice.value !== 'copy-command' && choice.value !== 'copy-folder') return null
  const command = choice.value === 'copy-command'
  const text = command ? choice.launchCommand : choice.profileDir
  if (!text) return null
  const host = choice.host === 'local' ? '' : ` for ${choice.host}`

  return { text, notice: `Copied ${command ? 'CLI command' : 'folder path'}${host}.` }
}

export const AccountMenu = { entries, rows, copyOf } as const
