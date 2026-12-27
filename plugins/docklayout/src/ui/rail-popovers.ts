import type { Html } from '@effect/ui/html'
import { Popover } from '@effect/ui-kit'
import { css } from '@notrecode/design'
import { headerChip } from '@notrecode/web-plugin/header-chip'
import { Menu } from '@notrecode/web-plugin/menu'
import { pageRegistry } from '@notrecode/web-plugin/page-registry'
import { PanelOffers } from '@notrecode/web-plugin/panel-offers'
import { viewToneOf } from '@notrecode/web-plugin/view-tint'
import { KeyHints } from '../keys.ts'
import { Layouts, Rail, Rails, type Group, type Panel, type RailFolder } from '@notrecode/runtime-contracts/layout'
import type { LayoutMessage as Messages, LayoutModel, TabPreview } from './model.ts'
import { railTileCategories } from './tile-categories.ts'
import type { LayoutChild, MenuKeysMount, PanelHeaderAction } from './view.ts'

/**
 * What a rail popover holds once open: a folder's name field, views and actions, or the rail `+`'s search and list; and
 * the group menu's searched views. A lazy chunk, fetched the first time one opens (`view.ts` draws the popover itself, empty until then), so a page whose
 * rail nobody opens carries none of it.
 */

const styles = {
  // The group menu's views (`groupViews`).
  menuSearch: css.class({
    boxSizing: 'border-box',
    flex: 'none',
    width: '100%',
    minHeight: '32px',
    marginTop: 0.5,
    marginBottom: 0.5,
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'sm',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    _placeholder: { color: 'fg-subtle' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
    touch: { minHeight: '44px', fontSize: 'base' },
    phone: { minHeight: '44px', fontSize: 'base' },
  }),
  // Seven 32 px rows, five and a half 44 px ones on touch: the rest scrolls inside, the actions and layouts stay put.
  // Short of room, the views give way first, down to three rows, so the group's actions and the layouts stay on screen; a list
  // of three rows or fewer keeps its height.
  menuViews: css.class({
    display: 'flex',
    flexDirection: 'column',
    flex: '0 1 auto',
    minHeight: '96px',
    maxHeight: '232px',
    overflowY: 'auto',
    '&:not(:has(> :nth-child(4)))': { minHeight: 'auto', overflowY: 'visible' },
  }),
  menuEmpty: css.class({ margin: 0, paddingInline: 1, paddingBlock: 1, color: 'fg-muted', fontSize: 'sm' }),
  // A phone's More sheet (`phoneMore`): rows down one column, a row with its close at the end.
  phoneMore: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0 }),
  phoneMoreRow: css.class({ display: 'flex', alignItems: 'center', minWidth: 0, '& > [role="menuitem"]': { flex: 1, minWidth: 0 } }),
  /** The kit's top-layer `dialog` draws nothing of its own; on a phone its backdrop dims the page behind the sheet. */
  floating: css.class({
    margin: 0,
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    overflow: 'visible',
    phone: { '&::backdrop': { backgroundColor: 'backdrop' } },
  }),
  // A phone's sheet places itself at the window's foot: the kit's placement steps aside.
  positioner: css.class({ phone: { display: 'contents' } }),
  // A rail popover (a folder's views, the `+`'s list) beside what opened it; a phone's is a sheet.
  popup: css.class({
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    width: '272px',
    // Never past the window: the search and the foot stay, the list between them scrolls (owner round 12, r12-img7).
    maxHeight: 'min(440px, calc(100dvh - 16px))',
    overflow: 'hidden',
    padding: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    boxShadow: 'popover',
    color: 'fg',
    phone: {
      position: 'fixed',
      insetInline: 0,
      bottom: 0,
      top: 'auto',
      width: '100%',
      maxWidth: '100%',
      maxHeight: '75vh',
      $raw: { paddingBottom: 'max(8px, env(safe-area-inset-bottom))' },
      borderBottomWidth: 0,
      borderBottomLeftRadius: 0,
      borderBottomRightRadius: 0,
    },
  }),
  // A sidebar's ⋯ menu (`actionsMenu`): the dock's menu surface, in the kit's top layer.
  actionsPopup: css.class({
    display: 'flex',
    flexDirection: 'column',
    boxSizing: 'border-box',
    minWidth: '200px',
    maxHeight: 'calc(100vh - 16px)',
    overflowY: 'auto',
    padding: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    boxShadow: 'popover',
    outline: 'none',
  }),
  // The All tabs switcher's preview under its rows (VS Code's Quick Open list, Raycast's row detail): the open tab's
  // name, its project and what it is doing, then the last lines its thread said.
  tabPreview: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    marginTop: 0.5,
    paddingInline: 1,
    paddingTop: 0.75,
    paddingBottom: 0.25,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
  }),
  tabPreviewTitle: css.class({ color: 'fg', fontSize: 'sm', fontWeight: 'medium', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  tabPreviewMeta: css.class({ color: 'fg-muted', fontSize: 'xs', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  // One line each: the host hands the preview its last lines already cut, so a row never grows under the pointer.
  tabPreviewLine: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  field: css.class({
    boxSizing: 'border-box',
    width: '100%',
    minHeight: '32px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'sm',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    flex: 'none',
    phone: { minHeight: '44px', fontSize: 'base' },
  }),
  // The part between the field and the foot scrolls: a long list never pushes Organize rail out of the popover.
  grid: css.class({ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 0.5, flex: '1 1 auto', minHeight: 0, overflowY: 'auto' }),
  view: css.class({
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: 0.5,
    minHeight: '64px',
    minWidth: 0,
    paddingBlock: 1,
    paddingInline: 0.5,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'xs',
    cursor: 'pointer',
    userSelect: 'none',
    touchAction: 'none',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    '&[aria-current="true"]': { backgroundColor: 'bg-active', color: 'fg' },
    // A reorder inside the open folder: the dragged view fades where it was, a line marks where it lands (a tab strip's).
    '&[data-dragging="true"]': { opacity: 0.4 },
    '&[data-insert="before"]::after': { content: '""', position: 'absolute', insetBlock: '6px', left: '-3px', width: '2px', backgroundColor: 'accent' },
    '&[data-insert="after"]::after': { content: '""', position: 'absolute', insetBlock: '6px', right: '-3px', width: '2px', backgroundColor: 'accent' },
  }),
  note: css.class({ margin: 0, paddingInline: 0.5, color: 'fg-muted', fontSize: 'sm' }),
  // One view's glyph on its plugin's subtle identity tone (Discover's colours), 24 px so the wash reads in a menu row.
  toneIcon: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flex: 'none',
    width: '24px',
    height: '24px',
    borderRadius: 'sm',
  }),
  // The folder's icon picker (Arc's and Notion's): Auto (the preview of its views) then the declared icons, one row.
  icons: css.class({ display: 'flex', flexWrap: 'wrap', gap: 0.25, flex: 'none' }),
  iconChoice: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '28px',
    height: '28px',
    padding: 0,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'transparent',
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    '&[aria-pressed="true"]': { borderColor: 'border-strong', backgroundColor: 'bg-active', color: 'fg' },
    phone: { width: '44px', height: '44px' },
  }),
  foot: css.class({
    display: 'flex',
    flexDirection: 'column',
    flex: 'none',
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    paddingTop: 0.5,
  }),
  list: css.class({ display: 'flex', flexDirection: 'column', flex: '1 1 auto', minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain' }),
  // A phone's rail folder in the sheet: a disclosure row (iOS Files' sidebar sections), its views indented under it.
  folder: css.class({
    display: 'flex',
    flexDirection: 'column',
    '& > summary': { listStyle: 'none' },
    '& > summary::-webkit-details-marker': { display: 'none' },
    '&[open] > summary [data-wb-chevron]': { transform: 'none' },
  }),
  chevron: css.class({ transform: 'rotate(-90deg)', transitionProperty: 'transform', transitionDuration: 'fast' }),
  count: css.class({ color: 'fg-subtle', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
  indent: css.class({ flex: 'none', width: '12px' }),
  // A checklist row's mark, drawn while it is checked (VS Code's menu check, at the row's end as macOS' View menu).
  check: css.class({ flex: 'none', width: '16px', color: 'fg-muted', textAlign: 'center', '[aria-checked="true"] > &': { '&::before': { content: '"✓"' } } }),
  // The tiles are a page of their own (the phone's Search screen): one 16 px edge, four tiles a row, 24 px between rows.
  // The top gap is the row gap, so every section title has the same 24 px above it.
  tileSet: css.class({ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0, paddingInline: 2, paddingTop: 3 }),
  tileHeading: css.class({ margin: 0, paddingBottom: 1, color: 'fg', fontWeight: 'semibold', $raw: { fontSize: '15px' } }),
  tileGrid: css.class({ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', rowGap: 3, columnGap: 0.5, minWidth: 0 }),
  tile: css.class({
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: 1,
    minWidth: 0,
    minHeight: '72px',
    padding: 0,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'xs',
    cursor: 'pointer',
    userSelect: 'none',
    touchAction: 'manipulation',
    _hover: { backgroundColor: 'bg-hover' },
    '&:focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
    touch: { minHeight: '72px', minWidth: '44px' },
    phone: { minHeight: '72px', minWidth: '44px' },
  }),
  tileIcon: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flex: 'none',
    width: '48px',
    height: '48px',
    borderRadius: 'md',
    '& > span': { width: '22px', height: '22px' },
  }),
  tileTitle: css.class({
    display: '-webkit-box',
    maxWidth: '100%',
    overflow: 'hidden',
    lineHeight: 'snug',
    textAlign: 'center',
    $raw: { WebkitBoxOrient: 'vertical', WebkitLineClamp: '2' },
  }),
  // The panels open in the main area, over the tiles: one folded row that counts them (the `folder` disclosure).
  openRow: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 1,
    minHeight: '44px',
    paddingInline: 2,
    color: 'fg',
    fontSize: 'base',
    fontWeight: 'medium',
    cursor: 'pointer',
    touchAction: 'manipulation',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
  }),
  openRows: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0, paddingInline: 1 }),
  tileSheet: css.class({ display: 'flex', flexDirection: 'column', gap: 1, minWidth: '220px' }),
  tileSheetName: css.class({ margin: 0, color: 'fg', fontSize: 'md', fontWeight: 'semibold' }),
  tileSheetDescription: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm', lineHeight: 'normal' }),
  tileSheetActions: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.25,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    paddingTop: 0.5,
  }),
}

/** The group a tile falls in: its view's category, or `other` for a view that names none. */
type TileCategory = NonNullable<ListedKind['category']> | 'other'

/** One quiet tone per category of tiles, so a group reads as one; the pinned group's tiles keep their own category's. */
const agentTone = css.class({ backgroundColor: 'accent-subtle', color: 'accent-ink' })
const tileTones = {
  agents: agentTone,
  work: agentTone,
  code: css.class({ backgroundColor: 'success-subtle', color: 'success-ink' }),
  system: css.class({ backgroundColor: 'warning-subtle', color: 'warning-ink' }),
  people: css.class({ backgroundColor: 'info-subtle', color: 'info-ink' }),
  other: css.class({ backgroundColor: 'bg-muted', color: 'fg-muted' }),
} satisfies Readonly<Record<TileCategory, string>>

/** A rail view as a phone's sheet lists it. */
interface RailPanelShown {
  readonly _tag: 'Panel'
  readonly panel: Panel
}

/** A rail folder as a phone's sheet lists it: its name and its views. */
interface RailFolderShown {
  readonly _tag: 'Folder'
  readonly folder: RailFolder
  readonly title: string
  readonly members: ReadonlyArray<Panel>
}

type RailShown = RailPanelShown | RailFolderShown

/** What the rail draws, in its order (its views, its folders named and with their views), for a phone's sheet. */
const railShown = <M, R>(inputs: RailPopoverInputs<M, R>, side: 'left' | 'right', tabs: ReadonlyArray<string>): ReadonlyArray<RailShown> => {
  const layout = inputs.model.layout
  const dock = Layouts.docksOf(layout)[side]
  const hidden = Rail.hiddenOf(dock)
  return Rail.entries(dock, tabs, { hidden: 'skip' }).flatMap((entry): ReadonlyArray<RailShown> => {
    if (entry._tag === 'Panel') {
      const panel = layout.panels[entry.panel]
      return panel === undefined ? [] : [{ _tag: 'Panel', panel }]
    }
    const members = entry.folder.panels.flatMap(id => (hidden.includes(id) ? [] : (layout.panels[id] ?? [])))
    const first = members[0]
    if (first === undefined) return []
    return [{ _tag: 'Folder', folder: entry.folder, title: entry.folder.name === '' ? inputs.titleOf(first) : entry.folder.name, members }]
  })
}

/** What the layout view lends a popover: its builders, its Model, and the look of its own rows. */
/** A kind as the `+` lists it. */
interface ListedKind {
  readonly id: string
  readonly title: string
  readonly plugin?: string
  /** More words the rail's search matches (`PanelKind.keywords`). */
  readonly keywords?: string
  /** What the view shows (`PanelKind.description`), named in a tile's sheet. */
  readonly description?: string
  /** The job the view serves (`PanelKind.category`): a phone's sheet groups the views by it. */
  readonly category?: 'agents' | 'work' | 'code' | 'system' | 'people'
  readonly newTab?: boolean
  readonly instanceKey?: string
  readonly params?: ReadonlyArray<string>
  readonly needs?: ReadonlyArray<string>
  readonly opensIn?: string
  readonly rail?: boolean
}

/** How the rail's contents list draws its views: rows (today's) or the grid of tiles a phone's sheet and search use. */
export type RailLook = 'rows' | 'tiles'

export interface RailPopoverInputs<M, R> {
  readonly h: Html.H<M>
  readonly model: LayoutModel
  readonly wrap: (message: Messages) => M
  /** The layout's Message constructors, lent so this chunk shares no module with the page's first load. */
  readonly messages: typeof Messages
  readonly kinds: ReadonlyArray<ListedKind>
  readonly iconOf: (kind: string | undefined) => string
  /** The icons a folder may wear, as the host declares them (`LayoutViewInputs.folderIcons`). */
  readonly folderIcons: ReadonlyArray<{ readonly name: string; readonly icon: string }>
  readonly titleOf: (panel: Panel) => string
  /** The layout's menu keyboard mount (`MenuKeys`), for a tile's sheet rows to step with arrows and activate with Enter. */
  readonly menuKeys?: (() => MenuKeysMount) | undefined
  /**
   * What a tab holds, for the All tabs switcher's preview (`LayoutViewInputs.tabPreview`): the project, what it is doing
   * and the last lines of its last message. `undefined` draws no preview for that row.
   */
  readonly tabPreview: ((panel: Panel) => TabPreview | undefined) | undefined
  /**
   * A panel's count pill: `rail` pinned over a tile's corner, `row` inline after a row's label. A row is no positioned
   * box, so a `rail` pill there would hang off the sheet's corner instead of its row.
   */
  readonly badgeOf: (panel: Panel, placement: 'rail' | 'row') => LayoutChild<M, R>
  readonly menuItem: (options: {
    readonly label: string
    readonly message: Messages
    readonly data: readonly [string, string]
    readonly icon: 'close' | 'layout' | 'folder' | 'pin' | 'splitRight'
  }) => LayoutChild<M, R>
  readonly classes: {
    readonly menuItem: string
    readonly icon: string
    readonly grow: string
    readonly railIcon: string
    readonly railLabel: string
    readonly heading: string
    readonly chevron: string
    readonly folderStack: string
    readonly folderMini: string
    readonly iconButton: string
    readonly close: string
  }
}

/** The views a folder shows and its name, as its tile reads them. */
interface FolderShown {
  readonly side: 'left' | 'right'
  readonly group: Group
  readonly folder: RailFolder
  readonly members: ReadonlyArray<Panel>
  /** The name a folder has until renamed: its first view's. */
  readonly fallback: string
  readonly collapsed: boolean
}

/** The folder's icon picker: Auto (the preview of its views, its default), then each icon the host declares. */
const iconPicker = <M, R>(inputs: RailPopoverInputs<M, R>, shown: FolderShown): LayoutChild<M, R> => {
  const { h, wrap, messages: LayoutMessage } = inputs
  if (inputs.folderIcons.length === 0) return null
  const choice = (options: { readonly name: string; readonly label: string; readonly glyph: LayoutChild<M, R> }) =>
    h.button
      .key(options.name)
      .attr('type', 'button')
      .class(styles.iconChoice)
      .attr('data-wb-folder-icon', options.name)
      .attr('aria-label', options.label)
      .attr('aria-pressed', String((shown.folder.icon ?? '') === options.name))
      .on(
        'click',
        wrap(
          LayoutMessage.EditedRail({
            edit:
              options.name === '' ? { _tag: 'SetFolderIcon', folder: shown.folder.id } : { _tag: 'SetFolderIcon', folder: shown.folder.id, icon: options.name },
          }),
        ),
      )
      .children(options.glyph)
  return h.div
    .class(styles.icons)
    .attr('role', 'group')
    .attr('aria-label', 'Folder icon')
    .children(
      choice({
        name: '',
        label: 'Folder icon: its views',
        glyph: h.span
          .class(inputs.classes.folderStack)
          .attr('aria-hidden', 'true')
          .children(shown.members.slice(0, 4).map(panel => h.span.class(inputs.classes.folderMini).children(h.span.class(inputs.iconOf(panel.kind))))),
      }),
      ...inputs.folderIcons.map(each =>
        choice({
          name: each.name,
          label: `Folder icon: ${each.name}`,
          glyph: h.span.class(inputs.classes.railIcon).attr('aria-hidden', 'true').children(h.span.class(each.icon)),
        }),
      ),
    )
}

/**
 * A folder opened in place (iOS): its name as a field at the top (Enter or leaving it renames), its views in a grid (a
 * click shows one, a press drags it out onto the rail or anywhere else), then Ungroup and Organize rail.
 */
const folderContents = <M, R>(inputs: RailPopoverInputs<M, R>, shown: FolderShown): ReadonlyArray<LayoutChild<M, R>> => {
  const { h, wrap, model, messages: LayoutMessage } = inputs
  const rename = wrap(LayoutMessage.EditedRail({ edit: { _tag: 'RenameFolder', folder: shown.folder.id, name: model.menuText } }))
  const dragging = model.gesture.value === 'dragging' ? model.gesture.context : undefined
  const target = dragging?.target
  const insertAt = target?._tag === 'Folder' && target.onto === shown.folder.id ? target.index : undefined
  const atOf = (panel: Panel) => shown.folder.panels.indexOf(panel.id)
  const lastAt = Math.max(-1, ...shown.members.map(atOf))
  const insert = (panel: Panel) => {
    if (insertAt === undefined) return undefined
    if (atOf(panel) === insertAt) return 'before'
    return insertAt > lastAt && atOf(panel) === lastAt ? 'after' : undefined
  }
  return [
    h.input
      .attr('id', `wb-folder-name-${shown.folder.id}`)
      .attr('type', 'text')
      .class(styles.field)
      .attr('aria-label', 'Folder name')
      .attr('placeholder', shown.fallback)
      .attr('data-wb-folder-name', shown.folder.id)
      .value(model.menuText)
      .on('input', ({ value }) => wrap(LayoutMessage.TypedMenuText({ value })))
      .on('blur', rename)
      .on('keydown', key => {
        if (key.key === 'Enter') return rename
        return undefined
      }),
    iconPicker(inputs, shown),
    shown.members.length === 0
      ? h.p.class(styles.note).attr('data-wb-folder-empty', '').children('Drag a rail icon onto this folder to add it.')
      : h.div
          .class(styles.grid)
          .attr('data-wb-folder-end', String(shown.folder.panels.length))
          .children(
            shown.members.map(panel =>
              h.button
                .key(panel.id)
                .attr('type', 'button')
                .class(styles.view)
                .attr('data-wb-folder-view', panel.id)
                .attr('data-wb-folder-at', String(atOf(panel)))
                .attr('data-dragging', String(dragging?.panel === panel.id))
                .attr('data-insert', insert(panel))
                .attr('aria-current', String(shown.group.active === panel.id && !shown.collapsed))
                .on('pointerdown', pointer =>
                  wrap(LayoutMessage.PressedTab({ panel: panel.id, x: pointer.x, y: pointer.y, button: pointer.pointerType === 'mouse' ? pointer.button : 0 })),
                )
                .on('click', wrap(LayoutMessage.ClickedRail({ panel: panel.id })))
                .children(
                  h.span
                    .class(styles.toneIcon, viewToneOf(kindPluginOf(inputs, panel.kind)).tint)
                    .attr('aria-hidden', 'true')
                    .children(h.span.class(inputs.iconOf(panel.kind))),
                  h.span.class(inputs.classes.railLabel).children(inputs.titleOf(panel)),
                  inputs.badgeOf(panel, 'rail'),
                ),
            ),
          ),
    h.div.class(styles.foot).children(
      inputs.menuItem({
        label: 'Ungroup',
        message: LayoutMessage.EditedRail({ edit: { _tag: 'DeleteFolder', folder: shown.folder.id } }),
        data: ['data-wb-folder-ungroup', shown.folder.id],
        icon: 'close',
      }),
      inputs.menuItem({
        label: 'Organize rail…',
        message: LayoutMessage.RequestedRailOrganize({ side: shown.side }),
        data: ['data-wb-rail-organize', shown.side],
        icon: 'layout',
      }),
    ),
  ]
}

const kindOfPanel = (inputs: { readonly kinds: ReadonlyArray<ListedKind> }, kind: string): ListedKind | undefined =>
  inputs.kinds.find(candidate => candidate.id === kind)

const kindPluginOf = (inputs: { readonly kinds: ReadonlyArray<ListedKind> }, kind: string): string => kindOfPanel(inputs, kind)?.plugin ?? kind

/**
 * What the rail `+` lists: every offer the shared registry policy allows (a thread view too, which follows the focused
 * thread; never one needing a named value), not on this rail yet, the ones shown most recently first.
 */
/** The jobs a phone's sheet groups views by, in its order, and the heading each card reads. */
const categories: ReadonlyArray<readonly [ListedKind['category'] | 'other', string]> = [
  ...railTileCategories.flatMap(entry => (entry.id === 'pinned' ? [] : [[entry.id, entry.label] as const])),
  ['other', 'Other'],
]

/** The menu key of a tile's sheet: `tile:<kind>` (in `LayoutModel.menu`), opened by a right click or the Menu key. */
export const tileMenuKey = (kind: string): string => `tile:${kind}`

const addableKinds = <M, R>(inputs: RailPopoverInputs<M, R>, onRail: ReadonlyArray<string>) => {
  const recent = inputs.model.recent.flatMap(id => inputs.model.layout.panels[id]?.kind ?? [])
  return PanelOffers.recentFirst(PanelOffers.railAdd(inputs.kinds, { onRail }), recent)
}

/** The icon a folder picked, beside its name on a phone's sheet; none while it previews its views. */
const folderGlyph = <M, R>(inputs: RailPopoverInputs<M, R>, folder: RailFolder): LayoutChild<M, R> => {
  const icon = inputs.folderIcons.find(each => each.name === folder.icon)?.icon
  return icon === undefined
    ? null
    : inputs.h.span.class(inputs.classes.icon).attr('aria-hidden', 'true').attr('data-wb-folder-glyph', folder.icon).children(inputs.h.span.class(icon))
}

/**
 * The rail's views on a phone's sheet: a view is a row that shows it, a folder a section that opens in place (collapsed
 * until tapped, as iOS Files' sidebar sections), its views indented under it.
 */
const railRows = <M, R>(inputs: RailPopoverInputs<M, R>, rail: ReadonlyArray<RailShown>): ReadonlyArray<LayoutChild<M, R>> => {
  const { h, wrap, messages: LayoutMessage } = inputs
  const row = (panel: Panel, member: boolean) =>
    h.button
      .key(panel.id)
      .attr('type', 'button')
      .attr('role', 'menuitem')
      .class(inputs.classes.menuItem)
      .attr('data-wb-rail-row', panel.id)
      .attr('data-wb-kind', panel.kind)
      // A pinned view keeps its job's tint, as it has in its job's card (visual council round 9).
      .attr('data-wb-view-category', inputs.kinds.find(kind => kind.id === panel.kind)?.category ?? 'other')
      .on('click', wrap(LayoutMessage.ActivatedTab({ panel: panel.id })))
      .children(
        member && h.span.class(styles.indent).attr('aria-hidden', 'true'),
        h.span
          .class(styles.toneIcon, viewToneOf(kindPluginOf(inputs, panel.kind)).tint)
          .attr('aria-hidden', 'true')
          .children(h.span.class(inputs.iconOf(panel.kind))),
        h.span.class(inputs.classes.grow).children(inputs.titleOf(panel)),
        inputs.badgeOf(panel, 'row'),
      )
  return rail.map(entry =>
    entry._tag === 'Panel'
      ? row(entry.panel, false)
      : h.details
          .key(entry.folder.id)
          .class(styles.folder)
          .attr('data-wb-rail-section', entry.folder.id)
          .children(
            h.summary
              .class(inputs.classes.menuItem)
              .attr('data-wb-rail-section-head', entry.folder.id)
              .children(
                h.span
                  .class(inputs.classes.icon)
                  .attr('aria-hidden', 'true')
                  .children(h.span.class(inputs.classes.chevron, styles.chevron).attr('data-wb-chevron', '')),
                folderGlyph(inputs, entry.folder),
                h.span.class(inputs.classes.grow).children(entry.title),
                h.span.class(styles.count).children(String(entry.members.length)),
              ),
            ...entry.members.map(panel => row(panel, true)),
          ),
  )
}

/** The Settings section of a view's plugin, as `plugin:<id>`, or none when that plugin has no Settings page. */
const settingsSectionValueOf = (kind: ListedKind | undefined): string | undefined => {
  const plugin = kind?.plugin
  if (plugin === undefined || plugin === '') return undefined
  const section = pageRegistry
    .of()
    .settingsSections()
    .find(candidate => candidate.plugin === plugin && candidate.group === 'plugins' && (candidate.opens ?? '') === '')
  return section === undefined ? undefined : `plugin:${section.id}`
}

/** One view as a tile: the row's icon, title and badge, with what its sheet needs. */
interface TileEntry<M, R> {
  readonly key: string
  readonly kind: string
  readonly title: string
  readonly icon: string
  readonly plugin: string
  readonly category: TileCategory
  readonly description: string | undefined
  readonly panel: Panel | undefined
  readonly pinned: boolean
  readonly action: Messages
  readonly badge: LayoutChild<M, R>
  readonly triggerId: string
}

const tileEntryOfPanel = <M, R>(
  inputs: RailPopoverInputs<M, R>,
  panel: Panel,
  options: { readonly pinned: boolean; readonly action: Messages; readonly keyPrefix?: string },
): TileEntry<M, R> => {
  const kind = kindOfPanel(inputs, panel.kind)
  return {
    key: `${options.keyPrefix ?? ''}${panel.id}`,
    kind: panel.kind,
    title: inputs.titleOf(panel),
    icon: inputs.iconOf(panel.kind),
    plugin: kindPluginOf(inputs, panel.kind),
    category: kind?.category ?? 'other',
    description: kind?.description,
    panel,
    pinned: options.pinned,
    action: options.action,
    badge: inputs.badgeOf(panel, 'rail'),
    triggerId: `wb-tile-${panel.id}`,
  }
}

const tileEntryOfKind = <M, R>(inputs: RailPopoverInputs<M, R>, kind: ListedKind, action: Messages): TileEntry<M, R> => ({
  key: kind.id,
  kind: kind.id,
  title: PanelOffers.title(kind),
  icon: inputs.iconOf(kind.id),
  plugin: kindPluginOf(inputs, kind.id),
  category: kind.category ?? 'other',
  description: kind.description,
  panel: undefined,
  pinned: false,
  action,
  badge: null,
  triggerId: `wb-tile-${kind.id}`,
})

/** A view as a tile button: tap opens it, a right click or the Menu key opens its sheet. */
const tileButton = <M, R>(inputs: RailPopoverInputs<M, R>, entry: TileEntry<M, R>): LayoutChild<M, R> => {
  const { h, wrap, messages: LayoutMessage } = inputs
  return h.button
    .key(entry.key)
    .attr('type', 'button')
    .attr('id', entry.triggerId)
    .attr('data-wb-tile', entry.kind)
    .attr('data-wb-kind', entry.kind)
    .attr('data-wb-view-category', entry.category)
    .attr('data-press-menu', '')
    .class(styles.tile)
    .on('click', wrap(entry.action))
    .on('contextmenu', click => wrap(LayoutMessage.ToggledMenu({ menu: tileMenuKey(entry.kind), at: { x: click.x, y: click.y } })), { preventDefault: true })
    .on(
      'keydown',
      key => (key.key === 'ContextMenu' || (key.shift && key.key === 'F10') ? wrap(LayoutMessage.ToggledMenu({ menu: tileMenuKey(entry.kind) })) : undefined),
      { preventDefault: true },
    )
    .children(
      h.span.class(styles.tileIcon, tileTones[entry.category]).attr('aria-hidden', 'true').children(h.span.class(entry.icon)),
      h.span.class(styles.tileTitle).children(entry.title),
      entry.badge ?? null,
    )
}

/** A tile's sheet: the view's name and description, Pin to the top or Unpin, Open, and Settings when it has settings. */
const tileSheet = <M, R>(inputs: RailPopoverInputs<M, R>, entry: TileEntry<M, R>): LayoutChild<M, R> => {
  const { h, model, messages: LayoutMessage } = inputs
  const pinned = Rails.pinnedPanel(model.layout, entry.kind)
  const section = settingsSectionValueOf(kindOfPanel(inputs, entry.kind))
  const point = model.menuPoint !== null && model.menuPoint.menu === model.menu ? { x: model.menuPoint.x, y: model.menuPoint.y } : null
  const list = h.div.class(styles.tileSheetActions).attr('role', 'menu').attr('aria-label', entry.title)
  const menu = (inputs.menuKeys === undefined ? list : list.onMount(inputs.menuKeys())).children(
    inputs.menuItem({
      label: pinned === undefined ? 'Pin to the top' : 'Unpin',
      message: LayoutMessage.PinnedView({ kind: entry.kind, pinned: pinned === undefined }),
      data: ['data-wb-tile-pin', ''],
      icon: 'pin',
    }),
    inputs.menuItem({
      label: 'Open',
      message: entry.action,
      data: ['data-wb-tile-open', ''],
      icon: 'splitRight',
    }),
    section !== undefined &&
      inputs.menuItem({
        label: 'Settings',
        message: LayoutMessage.OpenedPanel({ kind: 'settings-section', params: { section } }),
        data: ['data-wb-tile-settings', ''],
        icon: 'layout',
      }),
  )
  return popover(inputs, {
    id: `wb-tile-sheet-${entry.triggerId}`,
    label: entry.title,
    data: ['data-wb-tile-sheet', entry.kind],
    trigger: entry.triggerId,
    side: 'right',
    open: true,
    point,
    contents: [
      h.div
        .class(styles.tileSheet)
        .children(
          h.p.class(styles.tileSheetName).attr('data-wb-tile-name', '').children(entry.title),
          entry.description !== undefined &&
            entry.description !== '' &&
            h.p.class(styles.tileSheetDescription).attr('data-wb-tile-description', '').children(entry.description),
          menu,
        ),
    ],
  })
}

/** The rail contents as tiles: the views on the rail first, then each job's views. */
const tileContents = <M, R>(
  inputs: RailPopoverInputs<M, R>,
  options: {
    readonly side: 'left' | 'right'
    readonly end: number
    readonly onRail: ReadonlyArray<string>
    readonly tabs: ReadonlyArray<string>
    readonly only?: 'head' | 'tail'
    readonly search?: boolean | undefined
  },
): ReadonlyArray<LayoutChild<M, R>> => {
  const { h, wrap, model, messages: LayoutMessage } = inputs
  const query = model.menuText.trim().toLowerCase()
  const rail = model.phone && model.menuText.trim() === '' ? railShown(inputs, options.side, options.tabs) : []
  const kindRows = PanelOffers.matching(addableKinds(inputs, options.onRail), query)
  const titled = (panel: Panel) => query === '' || inputs.titleOf(panel).toLowerCase().includes(query)
  const hiddenPanels = Rail.hiddenOf(Layouts.docksOf(model.layout)[options.side])
    .flatMap(id => model.layout.panels[id] ?? [])
    .filter(titled)
  const openKind = (kind: ListedKind) =>
    LayoutMessage.OpenedPanel({
      kind: kind.id,
      params: {},
      to: { _tag: 'Dock', side: options.side, index: options.end },
      move: true,
    })
  const showHidden = (panel: Panel) => LayoutMessage.EditedRail({ edit: { _tag: 'SetHidden', panel: panel.id, hidden: false } })
  const pinnedEntries = rail
    .flatMap(entry => (entry._tag === 'Panel' ? [entry.panel] : entry.members))
    .map(panel => tileEntryOfPanel(inputs, panel, { pinned: true, action: LayoutMessage.ActivatedTab({ panel: panel.id }) }))
  const hiddenEntries = hiddenPanels.map(panel => tileEntryOfPanel(inputs, panel, { pinned: false, action: showHidden(panel), keyPrefix: 'hidden-' }))
  const kindEntries = kindRows.map(kind => tileEntryOfKind(inputs, kind, openKind(kind)))
  const addableShown = [...hiddenEntries, ...kindEntries]
  const groups = categories.flatMap(([category, label]) => {
    const members = addableShown.filter(entry => entry.category === category)
    return members.length === 0 ? [] : [{ category, label, members }]
  })
  const head = options.only !== 'tail'
  const tail = options.only !== 'head'
  const sheetEntry = [...pinnedEntries, ...addableShown].find(entry => model.menu === tileMenuKey(entry.kind))
  const noMatch = query !== '' && pinnedEntries.length === 0 && addableShown.length === 0 && rail.length === 0
  const field =
    head && options.search !== false
      ? h.input
          .attr('type', 'search')
          .class(styles.field)
          .attr('aria-label', 'Search views')
          .attr('placeholder', 'Search views')
          .attr('data-wb-rail-add-search', options.side)
          .value(model.menuText)
          .on('input', ({ value }) => wrap(LayoutMessage.TypedMenuText({ value })))
          .on('keydown', key => {
            if (key.key !== 'Enter') return undefined
            const first = [...pinnedEntries, ...addableShown][0]
            return first === undefined ? undefined : wrap(first.action)
          })
      : null
  const tiles = head
    ? h.div
        .class(styles.tileSet)
        .attr('data-wb-tile-set', '')
        .children(
          pinnedEntries.length > 0 &&
            h.div.attr('data-wb-tile-group', 'pinned').children(
              h.p
                .class(styles.tileHeading)
                .attr('aria-hidden', 'true')
                .children(model.phone ? 'Pinned' : 'On the rail'),
              h.div
                .class(styles.tileGrid)
                .attr('role', 'group')
                .attr('aria-label', model.phone ? 'Pinned' : 'On the rail')
                .children(...pinnedEntries.map(entry => tileButton(inputs, entry))),
            ),
          ...groups.map(group =>
            h.div
              .key(`tiles-${group.category}`)
              .attr('data-wb-tile-group', group.category)
              .children(
                h.p.class(styles.tileHeading).attr('aria-hidden', 'true').children(group.label),
                h.div
                  .class(styles.tileGrid)
                  .attr('role', 'group')
                  .attr('aria-label', group.label)
                  .children(...group.members.map(entry => tileButton(inputs, entry))),
              ),
          ),
          noMatch && h.p.class(styles.note).children(`No view matches “${model.menuText.trim()}”.`),
          sheetEntry !== undefined && tileSheet(inputs, sheetEntry),
        )
    : null
  const foot = !tail
    ? null
    : h.div.class(styles.foot).children(
        options.only === undefined &&
          inputs.menuItem({
            label: 'Hide',
            message: LayoutMessage.ToggledDock({ side: options.side, collapsed: true }),
            data: ['data-wb-rail-hide', options.side],
            icon: 'layout',
          }),
        options.only === undefined &&
          inputs.menuItem({
            label: 'Close',
            message: LayoutMessage.ClosedTab({ panel: Layouts.activePanel(model.layout)?.id ?? '' }),
            data: ['data-wb-rail-close', options.side],
            icon: 'close',
          }),
        !model.phone &&
          inputs.menuItem({
            label: 'New folder',
            message: LayoutMessage.EditedRail({ edit: { _tag: 'CreateFolder', side: options.side, name: '' } }),
            data: ['data-wb-rail-new-folder', options.side],
            icon: 'folder',
          }),
        inputs.menuItem({
          label: model.phone ? 'Edit pinned…' : 'Organize rail…',
          message: LayoutMessage.RequestedRailOrganize({ side: options.side }),
          data: ['data-wb-rail-organize', options.side],
          icon: 'layout',
        }),
      )
  return [field, tiles, foot]
}

/**
 * The rail `+` (Raycast's and Arc's compact launcher): a search, every view it can add (recent first) in a list that
 * scrolls, then New folder and Organize rail. A pick opens the view as the rail's last item. On a phone, which draws no
 * rail, the sheet first lists the rail's own views and folders, so it is the way to every view.
 */
const addContents = <M, R>(
  inputs: RailPopoverInputs<M, R>,
  options: {
    readonly side: 'left' | 'right'
    readonly end: number
    readonly onRail: ReadonlyArray<string>
    readonly tabs: ReadonlyArray<string>
    /**
     * A phone's More sheet draws the list in two places (`view.ts`, `part: 'phone-more'`): `head` is the search and the
     * rail's own views at the top, `tail` the views to add and Organize rail… under the app's own rows. Absent: all.
     */
    readonly only?: 'head' | 'tail'
    /** Rows (today's) or the grid of tiles a phone's sheet and search use. */
    readonly look?: RailLook | undefined
    /** `false` leaves out the 'Search views' field (a host with its own search, such as the Search screen). */
    readonly search?: boolean | undefined
  },
): ReadonlyArray<LayoutChild<M, R>> => {
  if (options.look === 'tiles') return tileContents(inputs, options)
  const { h, wrap, model, messages: LayoutMessage } = inputs
  // A phone draws no rail: its sheet lists the rail's views and folders first.
  const rail = model.phone && model.menuText.trim() === '' ? railShown(inputs, options.side, options.tabs) : []
  const onRail = rail.length > 0
  const query = model.menuText.trim().toLowerCase()
  const kinds = PanelOffers.matching(addableKinds(inputs, options.onRail), query)
  // A view open elsewhere (one instance) moves onto the rail: the + adds to the sidebar, it does not only show. A thread
  // view opens on no thread, so it follows the focused one.
  const openKind = (kind: ListedKind) =>
    wrap(
      LayoutMessage.OpenedPanel({
        kind: kind.id,
        params: {},
        to: { _tag: 'Dock', side: options.side, index: options.end },
        move: true,
      }),
    )
  // A view removed from this rail is addable again, listed first with the others (owner 2026-12-17): adding it shows the
  // same panel again, with its state, instead of opening a second one.
  const titled = (panel: Panel) => query === '' || inputs.titleOf(panel).toLowerCase().includes(query)
  const hidden = Rail.hiddenOf(Layouts.docksOf(model.layout)[options.side])
    .flatMap(id => model.layout.panels[id] ?? [])
    .filter(titled)
  // A wide page's list is a checklist of every view (VS Code's activity-bar menu): the ones on the strip checked, and
  // unchecking one removes it from the strip. A phone's sheet lists them to open instead (`rail` above).
  const strip = model.phone
    ? []
    : railShown(inputs, options.side, options.tabs)
        .flatMap(entry => (entry._tag === 'Panel' ? [entry.panel] : entry.members))
        .filter(titled)
  const showHidden = (panel: Panel) => wrap(LayoutMessage.EditedRail({ edit: { _tag: 'SetHidden', panel: panel.id, hidden: false } }))
  const checkRow = (panel: Panel) =>
    h.button
      .key(`on-${panel.id}`)
      .attr('type', 'button')
      .attr('role', 'menuitemcheckbox')
      .attr('aria-checked', 'true')
      .class(inputs.classes.menuItem)
      .attr('data-wb-rail-check', panel.id)
      .on('click', wrap(LayoutMessage.EditedRail({ edit: { _tag: 'SetHidden', panel: panel.id, hidden: true } })))
      .children(
        h.span
          .class(styles.toneIcon, viewToneOf(kindPluginOf(inputs, panel.kind)).tint)
          .attr('aria-hidden', 'true')
          .children(h.span.class(inputs.iconOf(panel.kind))),
        h.span.class(inputs.classes.grow).children(inputs.titleOf(panel)),
        h.span.class(styles.check).attr('aria-hidden', 'true'),
      )
  const addable = [
    ...hidden.map(panel => ({
      key: `hidden-${panel.id}`,
      kind: panel.kind,
      plugin: kindPluginOf(inputs, panel.kind),
      category: kindOfPanel(inputs, panel.kind)?.category,
      title: inputs.titleOf(panel),
      message: showHidden(panel),
    })),
    ...kinds.map(kind => ({
      key: kind.id,
      kind: kind.id,
      plugin: kind.plugin ?? kind.id,
      category: kind.category,
      title: PanelOffers.title(kind),
      message: openKind(kind),
    })),
  ]
  const dockGroup = Layouts.docksOf(model.layout)[options.side].group
  const shown = dockGroup === null ? undefined : model.layout.groups[dockGroup]?.active
  const head = options.only !== 'tail'
  const tail = options.only !== 'head'
  // A phone's sheet: the views to open join the rail's in the head's one list; the tail keeps Organize rail… alone.
  const oneList = model.phone && options.only !== undefined
  const addRow = (row: (typeof addable)[number]): LayoutChild<M, R> =>
    h.button
      .key(row.key)
      .attr('type', 'button')
      .attr('role', 'menuitem')
      .class(inputs.classes.menuItem)
      .attr('data-wb-rail-add-kind', row.kind)
      .attr('data-wb-view-category', row.category ?? 'other')
      .on('click', row.message)
      .children(
        h.span
          .class(styles.toneIcon, viewToneOf(row.plugin).tint)
          .attr('aria-hidden', 'true')
          .children(h.span.class(inputs.iconOf(row.kind))),
        h.span.class(inputs.classes.grow).children(row.title),
      )
  const noMatch: ReadonlyArray<LayoutChild<M, R>> =
    onRail || strip.length > 0 ? [] : [h.p.class(styles.note).children(`No view matches “${model.menuText.trim()}”.`)]
  const addRows: ReadonlyArray<LayoutChild<M, R>> = addable.length === 0 ? noMatch : addable.map(addRow)
  // A phone's sheet groups the other views by the job they serve, one card each, as GitHub's Home groups its rows (visual
  // council rounds 5–7: one A–Z list of twenty views is a list to read, not to find in). A view naming no job is Other.
  const byJob = categories.flatMap(([category, label]) => {
    const members = addable.filter(row => (row.category ?? 'other') === category)
    return members.length === 0 ? [] : [{ category, label, members }]
  })
  return [
    !head
      ? null
      : h.input
          .attr('type', 'search')
          .class(styles.field)
          .attr('aria-label', 'Search views')
          .attr('placeholder', 'Search views')
          .attr('data-wb-rail-add-search', options.side)
          .value(model.menuText)
          .on('input', ({ value }) => wrap(LayoutMessage.TypedMenuText({ value })))
          .on('keydown', key => {
            if (key.key !== 'Enter') return undefined
            return addable[0]?.message
          }),
    h.div
      .attr('role', 'menu')
      .attr('aria-label', options.only === 'tail' ? 'More views' : 'Views')
      .class(styles.list)
      .children(
        // A phone has no rail to name: its sheet calls the rail's views Pinned, and the rest More views.
        head &&
          (onRail || strip.length > 0) &&
          h.p
            .class(inputs.classes.heading)
            .attr('aria-hidden', 'true')
            .children(model.phone ? 'Pinned' : 'On the rail'),
        ...(head ? railRows(inputs, rail) : []),
        ...(head ? strip.map(checkRow) : []),
        tail &&
          !oneList &&
          (options.only === 'tail' || onRail || strip.length > 0) &&
          addable.length > 0 &&
          h.p
            .class(inputs.classes.heading)
            .attr('aria-hidden', 'true')
            .children(model.phone ? 'More views' : 'Add to the rail'),
        ...(tail && !oneList ? addRows : []),
      ),
    // A phone's sheet: the pinned views on one card, then a card per job, as GitHub's Home puts Favorites over the rest.
    ...(!(head && oneList)
      ? []
      : addable.length === 0
        ? noMatch.length === 0
          ? []
          : [
              h.div
                .attr('role', 'menu')
                .attr('aria-label', 'Views')
                .class(styles.list)
                .children(...noMatch),
            ]
        : byJob.map(group =>
            h.div
              .key(`job-${group.category}`)
              .attr('role', 'menu')
              .attr('aria-label', group.label)
              .attr('data-wb-view-category', group.category)
              .class(styles.list)
              .children(h.p.class(inputs.classes.heading).attr('aria-hidden', 'true').children(group.label), ...group.members.map(addRow)),
          )),
    !tail
      ? null
      : h.div.class(styles.foot).children(
          // The phone's More sheet has no dock of its own to hide or close.
          options.only === undefined &&
            inputs.menuItem({
              label: 'Hide',
              message: LayoutMessage.ToggledDock({ side: options.side, collapsed: true }),
              data: ['data-wb-rail-hide', options.side],
              icon: 'layout',
            }),
          options.only === undefined &&
            shown !== undefined &&
            inputs.menuItem({
              label: 'Close',
              message: LayoutMessage.ClosedTab({ panel: shown }),
              data: ['data-wb-rail-close', options.side],
              icon: 'close',
            }),
          // A phone draws no rail to drop views into a folder: it offers none to make.
          !model.phone &&
            inputs.menuItem({
              label: 'New folder',
              message: LayoutMessage.EditedRail({ edit: { _tag: 'CreateFolder', side: options.side, name: '' } }),
              data: ['data-wb-rail-new-folder', options.side],
              icon: 'folder',
            }),
          inputs.menuItem({
            label: model.phone ? 'Edit pinned…' : 'Organize rail…',
            message: LayoutMessage.RequestedRailOrganize({ side: options.side }),
            data: ['data-wb-rail-organize', options.side],
            icon: 'layout',
          }),
        ),
  ]
}

/**
 * A phone's More sheet body (`view.ts`, `part: 'phone-more'` and `'phone-more-views'`), for a host that draws a
 * phone's bottom bar. `head`: the search, the panels open in the main area (each with its close), then
 * the rail's views; `tail`: the views to add and Organize rail…, which the host draws under its own rows. Slack's You
 * tab and GitHub's Home list every destination on one scrolling page; the rail's + rows keep one list of views.
 */
const phoneMore = <M, R>(
  inputs: RailPopoverInputs<M, R>,
  options: {
    readonly only: 'head' | 'tail'
    readonly newTab: boolean
    /** The rail's views as tiles, with or without their search field; the `tail` is always rows. */
    readonly tiles?: { readonly search?: boolean | undefined } | undefined
  },
) => {
  const { h, wrap, model, messages: LayoutMessage } = inputs
  const tiles = options.only === 'head' ? options.tiles : undefined
  const dock = Layouts.docksOf(model.layout).left
  const tabs: ReadonlyArray<string> = dock.group === null ? [] : (model.layout.groups[dock.group]?.panels ?? [])
  const onRail = tabs.flatMap(id => model.layout.panels[id]?.kind ?? [])
  const contents = options.newTab
    ? addContents(inputs, {
        side: 'left',
        end: tabs.length,
        onRail,
        tabs,
        only: options.only,
        look: tiles === undefined ? 'rows' : 'tiles',
        search: tiles?.search,
      })
    : []
  if (options.only === 'tail')
    return h.div
      .class(styles.phoneMore)
      .attr('data-wb-phone-more-views', '')
      .children(...contents)
  const query = model.menuText.trim().toLowerCase()
  const current = Layouts.activePanel(model.layout)
  const open = Layouts.panelOrder(model.layout).filter(
    panel => !tabs.includes(panel.id) && (query === '' || inputs.titleOf(panel).toLowerCase().includes(query)),
  )
  const [field, ...rest] = contents
  const openRows = open.map(panel =>
    h.div
      .key(panel.id)
      .class(styles.phoneMoreRow)
      .children(
        h.button
          .attr('type', 'button')
          .attr('role', 'menuitem')
          .class(inputs.classes.menuItem)
          .attr('data-wb-tab-list-item', panel.id)
          .attr('aria-current', String(panel.id === current?.id))
          .on('click', wrap(LayoutMessage.ActivatedTab({ panel: panel.id })))
          .children(
            h.span
              .class(inputs.classes.icon)
              .attr('aria-hidden', 'true')
              .children(h.span.class(inputs.iconOf(panel.kind))),
            h.span.class(inputs.classes.grow).children(inputs.titleOf(panel)),
            inputs.badgeOf(panel, 'row'),
          ),
        h.button
          .attr('type', 'button')
          .class(inputs.classes.iconButton)
          .attr('data-wb-switch-close', panel.id)
          .attr('aria-label', `Close ${inputs.titleOf(panel)}`)
          .on('click', wrap(LayoutMessage.ClosedTab({ panel: panel.id })))
          .children(h.span.class(inputs.classes.close).attr('aria-hidden', 'true')),
      ),
  )
  return h.div
    .class(styles.phoneMore)
    .attr('data-wb-phone-more-sheet', '')
    .children(
      field ?? null,
      // One open page is the page under the sheet: a list of it alone reads as a stray row (visual council round 4).
      open.length > 1 &&
        tiles !== undefined &&
        h.details
          .key('open')
          .class(styles.folder)
          .attr('data-wb-open-fold', '')
          .children(
            h.summary
              .class(styles.openRow)
              .children(
                `${String(open.length)} open ${open.length === 1 ? 'page' : 'pages'}`,
                h.span.class(inputs.classes.chevron, styles.chevron).attr('data-wb-chevron', '').attr('aria-hidden', 'true'),
              ),
            h.div
              .attr('role', 'menu')
              .attr('aria-label', 'Open')
              .class(styles.openRows)
              .children(...openRows),
          ),
      open.length > 1 &&
        tiles === undefined &&
        h.div
          .attr('role', 'menu')
          .attr('aria-label', 'Open')
          .class(styles.phoneMore)
          .children(h.p.class(inputs.classes.heading).attr('aria-hidden', 'true').children('Open'), ...openRows),
      ...rest,
    )
}

/** What `view.ts` asks of one rail popover: where it hangs, what it holds, and the control that opened it. */
interface RailPopoverShown<M, R> {
  readonly id: string
  readonly label: string
  readonly data: readonly [string, string]
  readonly trigger: string
  /** The rail it hangs from (beside it), or a menu button's edge: below a group's ⋯, above the status bar's chip. */
  readonly side: 'left' | 'right' | 'below' | 'above'
  readonly open: boolean
  /** Where a right click opened it (client px): it hangs at the pointer instead of beside its control. */
  readonly point: { readonly x: number; readonly y: number } | null
  readonly contents: ReadonlyArray<LayoutChild<M, R>>
}

const popoverSide = { left: 'inline-end', right: 'inline-start', below: 'bottom', above: 'top' } as const

/**
 * The kit's Popover around a rail popover's contents: beside its control (right of the left rail, left of the right
 * one), closed by a press outside or Escape, the focus back on the control. A press on the control is its own toggle.
 */
const popover = <M, R>(inputs: RailPopoverInputs<M, R>, shown: RailPopoverShown<M, R>): LayoutChild<M, R> => {
  const { h } = inputs
  return Popover(h, {
    key: shown.id,
    props: {
      open: shown.open,
      id: shown.id,
      triggerId: shown.trigger,
      anchor: shown.point === null ? shown.trigger : { x: shown.point.x, y: shown.point.y, width: 0, height: 0 },
      side: popoverSide[shown.side],
      align: shown.side === 'below' && shown.point === null ? 'end' : 'start',
      sideOffset: 4,
      collisionPadding: 8,
      // A phone opens its sheet by a tap: the kit then focuses the sheet, not its search field, so the software keyboard
      // waits for the person to choose to search (dogfood 2026-12-05 d-phone #4). A desktop's search takes the caret.
      openMethod: inputs.model.phone ? 'touch' : null,
    },
    onEmit: {
      RequestedOpen: () => undefined,
      // Escape in a layout's naming form backs out of the form first, as the field's own Cancel does.
      RequestedClose: ({ reason }) =>
        reason === 'trigger-press'
          ? undefined
          : inputs.wrap(
              reason === 'escape-key' && inputs.model.presetForm !== null ? inputs.messages.CancelledPresetForm() : inputs.messages.ToggledMenu({ menu: null }),
            ),
      Settled: () => undefined,
    },
    view: parts => {
      const portal = parts.portal(h.dialog.class(styles.floating))
      return h.span.children(
        ...(portal === undefined
          ? []
          : [
              portal.children(
                parts.positioner(h.div.class(styles.positioner)).children(
                  parts
                    .popup(h.div)
                    .attr('aria-label', shown.label)
                    .attr(shown.data[0], shown.data[1])
                    .class(styles.popup)
                    // A click inside that no row takes (between two views, the one a drop just left) is the popover's own,
                    // never its folder tile's toggle: the popover sits inside the tile.
                    .on('click', () => undefined)
                    // A right click inside is its own (a field's paste menu), never the rail's beneath it.
                    .on('contextmenu', () => undefined)
                    .children(shown.contents),
                ),
              ),
            ]),
      )
    },
  })
}

/** The new-thread page's kind: the group menu's views start with it. */
const newThreadKind = 'thread'

/**
 * The group menu's views (owner 2026-12-18): New thread first, as on the new tab's launcher (a thread view opens from its
 * thread, so the offers leave it out), then what the new tab offers, recent first, under one search (VS Code's quick
 * open, Raycast). The list scrolls within its own height, so the group's actions and the layouts stay in view.
 */
const groupViews = <M, R>(inputs: RailPopoverInputs<M, R>, options: { readonly group: string }): ReadonlyArray<LayoutChild<M, R>> => {
  const { h, wrap, model, messages: LayoutMessage } = inputs
  const recent = model.recent.flatMap(id => model.layout.panels[id]?.kind ?? [])
  const newThread = inputs.kinds.flatMap(kind => (kind.id === newThreadKind ? [{ ...kind, title: 'New thread' }] : []))
  const offered = PanelOffers.recentFirst(PanelOffers.of(inputs.kinds), recent)
  const views = PanelOffers.matching([...newThread, ...offered], model.menuText)
  const openView = (kind: ListedKind) =>
    wrap(
      LayoutMessage.OpenedPanel({
        kind: kind.id,
        params: {},
        to: { _tag: 'Center', group: options.group },
      }),
    )
  return [
    h.input
      .attr('type', 'search')
      .class(styles.menuSearch)
      .attr('aria-label', 'Search views')
      .attr('placeholder', 'Search views')
      .attr('data-wb-menu-search', options.group)
      .value(model.menuText)
      .on('input', ({ value }) => wrap(LayoutMessage.TypedMenuText({ value })))
      // Enter opens the first match, as Raycast and VS Code's quick open do.
      .on('keydown', ({ key }) => (key === 'Enter' && views[0] !== undefined ? openView(views[0]) : undefined)),
    h.div
      .class(styles.menuViews)
      .attr('data-wb-menu-views', options.group)
      .children(
        ...(views.length === 0
          ? [h.p.class(styles.menuEmpty).attr('data-wb-menu-empty', options.group).children(`No view matches “${model.menuText.trim()}”.`)]
          : views.map(kind =>
              h.button
                .key(kind.id)
                .attr('type', 'button')
                .attr('role', 'menuitem')
                .class(inputs.classes.menuItem)
                .attr('data-wb-open-kind', kind.id)
                .on('click', openView(kind))
                .children(
                  h.span
                    .class(inputs.classes.icon)
                    .attr('aria-hidden', 'true')
                    .children(h.span.class(inputs.iconOf(kind.id))),
                  h.span.class(inputs.classes.grow).children(kind.id === newThreadKind ? kind.title : PanelOffers.title(kind)),
                ),
            )),
      ),
  ]
}

/** One entry of a sidebar's ⋯ menu: the message it runs, none while disabled, and the mark that names it. */
export interface ActionsMenuEntry<M, R> {
  readonly label: string
  readonly icon: LayoutChild<M, R>
  readonly mark: readonly [name: string, value: string]
  readonly message: M | undefined
  /** A tab list's row: whether it is the shown tab (`aria-current`), and the panel it stands for. */
  readonly current?: boolean
  readonly panel?: string
}

const entryValue = <M, R>(entry: ActionsMenuEntry<M, R>) => entry.mark.join('=')

/**
 * The preview under the All tabs rows: the open tab whose row rested (`LayoutModel.tabPreview`), as its name, its project
 * and what it is doing, then the last lines of its thread's last message. A row the host cannot describe (a tab whose
 * thread is gone) draws nothing, and a phone draws nothing: its sheet leaves the room to the rows.
 */
const tabPreviewBox = <M, R>(
  inputs: RailPopoverInputs<M, R>,
  tabs: { readonly panels: ReadonlyArray<Panel>; readonly current: string } | undefined,
): LayoutChild<M, R> => {
  const { h, model } = inputs
  const row = model.tabPreview
  if (row === '' || model.phone || tabs === undefined) return null
  const panel = tabs.panels.find(each => each.id === row)
  const preview = panel === undefined ? undefined : inputs.tabPreview?.(panel)
  if (panel === undefined || preview === undefined) return null
  const meta = [preview.project, preview.state].filter((each): each is string => each !== undefined && each !== '')
  return h.div
    .class(styles.tabPreview)
    .attr('data-wb-tab-preview', panel.id)
    .children(
      h.div.class(styles.tabPreviewTitle).children(inputs.titleOf(panel)),
      meta.length > 0 && h.div.class(styles.tabPreviewMeta).attr('data-wb-tab-preview-meta', panel.id).children(meta.join(' · ')),
      ...preview.lines.slice(0, 2).map(line => h.p.class(styles.tabPreviewLine).children(line)),
    )
}

/**
 * A dock menu on the kit's Menu, as the work list's and the settings rows' are: in the top layer beside its button
 * (`${id}-button`), flipped or shifted to stay in the window, the arrows, typeahead and Escape from the kit, the focus
 * back on the button when it closes. Its rows: a view's folded actions, a group's tabs, then the dock's own entries,
 * each printing the keys that run it.
 */
const actionsMenu = <M, R>(
  inputs: RailPopoverInputs<M, R>,
  options: {
    readonly id: string
    readonly label: string
    readonly actions?: ReadonlyArray<PanelHeaderAction<M>>
    readonly tabs?: { readonly panels: ReadonlyArray<Panel>; readonly current: string }
    readonly entries?: ReadonlyArray<ActionsMenuEntry<M, R>>
  },
): LayoutChild<M, R> => {
  const { h } = inputs
  const triggerId = `${options.id}-button`
  const entries: ReadonlyArray<ActionsMenuEntry<M, R>> = [
    ...(options.tabs?.panels ?? []).map(panel => ({
      label: inputs.titleOf(panel),
      icon: null,
      mark: ['data-wb-tab-list-item', panel.id] as const,
      message: inputs.wrap(inputs.messages.ActivatedTab({ panel: panel.id })),
      current: panel.id === options.tabs?.current,
      panel: panel.id,
    })),
    ...(options.actions ?? []).map(action => ({
      label: action.title,
      icon: h.span
        .class(inputs.classes.icon)
        .attr('aria-hidden', 'true')
        .children(action.icon !== undefined && h.span.class(action.icon)),
      mark: ['data-wb-panel-action-item', action.id] as const,
      message: action.disabled === undefined ? action.message : undefined,
    })),
    ...(options.entries ?? []),
  ]
  return Menu(h, {
    key: options.id,
    props: {
      open: true,
      id: options.id,
      triggerId,
      anchor: triggerId,
      items: entries.map(entry => ({ value: entryValue(entry), label: entry.label, disabled: entry.message === undefined })),
      side: 'bottom',
      align: 'end',
      sideOffset: 4,
      collisionPadding: 8,
      collisionAvoidance: { side: 'flip', align: 'shift', fallbackAxisSide: 'none' },
    },
    onEmit: {
      Picked: ({ value }) => entries.find(entry => entryValue(entry) === value)?.message,
      // The arrows and the pointer report the row they move to: a tab's row names its panel, so its preview can follow
      // once it rests there (`PreviewSettled`); any other row clears it.
      Highlighted: ({ value }) => inputs.wrap(inputs.messages.HighlightedTabRow({ row: entries.find(entry => entryValue(entry) === value)?.panel ?? '' })),
      RequestedQuery: () => undefined,
      Settled: () => undefined,
      RequestedOpen: () => undefined,
      // The button's own click toggles it: a press on the button is not one outside.
      RequestedClose: ({ reason }) => (reason === 'trigger-press' ? undefined : inputs.wrap(inputs.messages.ToggledMenu({ menu: null }))),
    },
    view: menu =>
      menu.positioner(h.div.class(headerChip.positioner)).children(
        menu
          .popup(h.div.class(styles.actionsPopup))
          .attr('aria-label', options.label)
          .children(
            ...entries.map(entry =>
              menu
                .item({ element: h.div, value: entryValue(entry) })
                .class(inputs.classes.menuItem)
                .attr(entry.mark[0], entry.mark[1])
                .attr('aria-current', entry.current === undefined ? undefined : String(entry.current))
                .attr('data-wb-keys', KeyHints.entry(entry.mark))
                .children(entry.icon, entry.label),
            ),
            tabPreviewBox(inputs, options.tabs),
          ),
      ),
  })
}

/** The rail popovers' contents and the kit popover they hang in, loaded on first open. */
export class RailPopovers {
  static readonly actionsMenu = actionsMenu
  static readonly groupViews = groupViews
  static readonly folderContents = folderContents
  static readonly addContents = addContents
  static readonly phoneMore = phoneMore
  static readonly popover = popover
  static readonly tileMenuKey = tileMenuKey
}
