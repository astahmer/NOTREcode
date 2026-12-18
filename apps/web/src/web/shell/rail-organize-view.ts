import { UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { SelectField } from '@notrecode/web-plugin/select-field'
import { Schema } from 'effect'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { classes, truncate } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { gripGlyph } from '@notrecode/web-plugin/grip'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { PaletteCommand, pageCommandId } from '@notrecode/web-plugin/palette-command'
import { styles as settingStyles } from '@notrecode/web-plugin/settings-form/styles'

/**
 * Organize rail (owner round 11): every view of a sidebar's rail and its folders in one list, as VS Code's activity bar
 * menu (show / hide each view, Reset), Arc's sidebar (drag views into folders, rename them in place) and iOS's home-screen
 * editing (folders made by dropping one icon onto another) arrange theirs. A drag reorders (its row's top or bottom half)
 * or folds into a folder (a folder row's middle); each row's folder picker and Alt+↑/↓ are the same edits without a
 * pointer. Every edit is a typed page command (`page.rail.*`), so a click, a key and an agent run the same one. One
 * instance per rail, left then right, each headed by its name and the switch that shows or folds its sidebar (VS Code's
 * Customize Layout: the primary and the secondary side bar, each with its own visibility).
 *
 * A child of the shell root and a chunk of its own, loaded when the panel is first drawn.
 */

const RailRow = Schema.Struct({
  /** A panel id for a view, a folder id (`f<n>`) for a folder. */
  key: Schema.String,
  kind: Schema.Literals(['view', 'folder']),
  title: Schema.String,
  icon: Schema.String,
  hidden: Schema.Boolean,
  /** The folder a view sits in, `''` for none. */
  folder: Schema.String,
  /** Its place among the rail's items (hidden ones counted); a view in a folder has its folder's. */
  index: Schema.Int,
  /** Why the view cannot open (its plugin is gone), `''` when it can: the row is greyed, switched off, and offers Remove. */
  unavailable: Schema.String,
  /** The rail section it sits in: `foot` lists it under Bottom, with `index` its place in the foot. */
  section: Schema.Literals(['top', 'foot']),
})
export type RailRow = typeof RailRow.Type

const RailOrganizeProps = Schema.Struct({
  side: Schema.Literals(['left', 'right']),
  rows: Schema.Array(RailRow),
  /** Whether the rail's sidebar shows; folded, only the rail draws. */
  shown: Schema.Boolean,
  /** Folders or hidden views to undo; a rail at its default disables Reset to default (VS Code's greyed Reset Menu). */
  resettable: Schema.Boolean,
})

const RailOrganizeEvents = UiSchema.TaggedEnum({ Ran: { command: PaletteCommand } })

const RailOrganizeMessage = UiSchema.TaggedEnum({
  Ran: { command: PaletteCommand },
  TypedName: { folder: Schema.String, value: Schema.String },
  Dropped: { key: Schema.String, onto: Schema.String, half: Schema.Literals(['before', 'middle', 'after']) },
})

/** A drag carries its rail's side: a row reorders within its own rail. */
const dragTypeOf = (side: 'left' | 'right') => `application/x-notrecode-rail-item-${side}`

const styles = {
  page: css.class({ display: 'flex', flexDirection: 'column', gap: 2, maxWidth: '640px', padding: 3, phone: { padding: 1.5 } }),
  bar: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1 }),
  grow: css.class({ flex: 1 }),
  list: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, margin: 0, padding: 0, listStyle: 'none' }),
  heading: css.class({ margin: 0, paddingInline: 1, paddingTop: 1, color: 'fg-subtle', fontSize: 'xs', fontWeight: 'semibold' }),
  railTitle: css.class({ margin: 0, color: 'fg', fontSize: 'md', fontWeight: 'semibold' }),
  row: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    minHeight: '40px',
    paddingInline: 1,
    borderRadius: 'sm',
    color: 'fg',
    fontSize: 'md',
    outlineOffset: '-2px',
    _hover: { backgroundColor: 'bg-hover' },
    '&[data-hidden="true"]': { color: 'fg-subtle' },
    '&[data-unavailable]': { color: 'fg-subtle' },
    phone: { minHeight: '44px' },
  }),
  // A row that cannot open: its title over the reason, which wraps on a phone instead of being cut.
  stack: css.class({ display: 'flex', flexDirection: 'column', flex: 1, minWidth: 0, paddingBlock: 0.5 }),
  reason: css.class({ color: 'fg-subtle', fontSize: 'xs' }),
  member: css.class({ paddingLeft: 5, phone: { paddingLeft: 4 } }),
  // The shared grip, as Linear's and Notion's rows draw theirs. A finger reorders with the folder picker instead.
  handle: css.class({ color: 'fg-subtle', cursor: 'grab', _active: { cursor: 'grabbing' }, touch: { display: 'none' } }),
  icon: css.class({ display: 'inline-flex', flex: 'none', color: 'fg-subtle' }),
  title: css.class({ flex: 1, minWidth: 0 }),
  name: css.class({
    flex: 1,
    minWidth: 0,
    minHeight: '28px',
    paddingInline: 0.75,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'transparent',
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'md',
    _hover: { borderColor: 'border-strong' },
    '&:focus': { borderColor: 'border-strong', backgroundColor: 'bg' },
    phone: { minHeight: '44px', fontSize: 'base' },
  }),
  count: css.class({ color: 'fg-subtle', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
  picker: css.class({ flex: 'none', width: '144px', phone: { width: '120px' } }),
}

const RailOrganizeDef = Html.component({
  name: 'RailOrganize',
  props: RailOrganizeProps,
  model: Schema.Struct({ names: Schema.Record(Schema.String, Schema.String) }),
  message: RailOrganizeMessage,
  events: RailOrganizeEvents,
})

const command = (name: string, input: Schema.Json) => ({ id: pageCommandId(name), input })

/** The rail across from `side`; a view row moves there with the same `page.tab.layout` its rail icon's menu runs. */
const otherRailOf = (side: 'left' | 'right') => (side === 'left' ? 'right' : 'left')

export const toOtherRail = (side: 'left' | 'right', panel: string) =>
  command('tab.layout', { panel, action: otherRailOf(side) === 'left' ? 'toLeft' : 'toRight' })

/** Where a dropped row goes: before or after the row it fell on, or into it when that row is a folder (or in one). */
const dropCommand = (rows: ReadonlyArray<RailRow>, drop: { readonly key: string; readonly onto: string; readonly half: 'before' | 'middle' | 'after' }) => {
  const moved = rows.find(row => row.key === drop.key)
  const onto = rows.find(row => row.key === drop.onto)
  if (moved === undefined || onto === undefined || moved.key === onto.key) return undefined
  if (moved.kind === 'view' && onto.section === 'foot') {
    const index = onto.index + (drop.half === 'after' ? 1 : 0) - (moved.section === 'foot' && moved.index < onto.index ? 1 : 0)
    return command('rail.section', { item: moved.key, section: 'foot', index: Math.max(index, 0) })
  }
  if (moved.section === 'foot') return command('rail.section', { item: moved.key, section: 'top' })
  if (moved.kind === 'view' && onto.kind === 'folder' && drop.half === 'middle') return command('rail.folder.add', { panel: moved.key, onto: onto.key })
  if (moved.kind === 'view' && onto.folder !== '') return command('rail.folder.add', { panel: moved.key, onto: onto.folder })
  // A view leaving its folder lands beside the row it fell on; the remove puts it after its folder first.
  const index = onto.index + (drop.half === 'after' ? 1 : 0) - (moved.folder === '' && moved.index < onto.index ? 1 : 0)
  return command('rail.reorder', { item: moved.key, index: Math.max(index, 0) })
}

export const RailOrganizeView = RailOrganizeDef.make({
  init: $ => $.set({ names: {} }),
  update: {
    Ran: ($, { command: ran }) => $.emit(RailOrganizeEvents.Ran({ command: ran })),
    TypedName: ($, { folder, value }) => $.evolve({ names: names => ({ ...names, [folder]: value }) }),
    Dropped: ($, drop) => {
      const ran = dropCommand($.props.rows, drop)
      return ran === undefined ? $.model : $.emit(RailOrganizeEvents.Ran({ command: ran }))
    },
  },
  view: (h, model) => {
    const rows = h.props.rows
    const side = h.props.side
    const dragType = dragTypeOf(side)
    const railName = side === 'left' ? 'Left rail' : 'Right rail'
    const folders = rows.filter(row => row.kind === 'folder')
    const foot = rows.filter(row => row.section === 'foot')
    const run = (name: string, input: Schema.Json) => RailOrganizeMessage.Ran({ command: command(name, input) })

    const switchFor = (row: RailRow) =>
      h.button
        .attr('type', 'button')
        .attr('role', 'switch')
        .class(settingStyles.switchTarget)
        .attr('aria-checked', String(!row.hidden && row.unavailable === ''))
        .disabled(row.unavailable !== '')
        .attr('aria-label', `Show ${row.title} on the rail`)
        .attr('data-rail-show', row.key)
        .on('click', run('rail.hide', { panel: row.key, hidden: !row.hidden }))
        .children(h.span.class(settingStyles.track).attr('aria-hidden', 'true'))

    const folderPicker = (row: RailRow) =>
      h.div.class(styles.picker).children(
        SelectField(h, {
          key: `rail-folder-${row.key}`,
          props: {
            id: `rail-folder-${row.key}`,
            label: `Folder of ${row.title}`,
            value: row.folder,
            options: [{ value: '', label: 'No folder' }, ...folders.map(folder => ({ value: folder.key, label: folder.title }))],
          },
          onEmit: {
            Changed: ({ value }) =>
              value === ''
                ? RailOrganizeMessage.Ran({ command: command('rail.folder.remove', { panel: row.key }) })
                : RailOrganizeMessage.Ran({ command: command('rail.folder.add', { panel: row.key, onto: value }) }),
          },
        }),
      )

    const nameField = (row: RailRow) => {
      const typed = model.names[row.key]
      const value = typed ?? row.title
      const rename = run('rail.folder.rename', { folder: row.key, name: value })
      return h.input
        .attr('type', 'text')
        .class(styles.name)
        .attr('aria-label', 'Folder name')
        .attr('data-rail-folder-name', row.key)
        .value(value)
        .on('input', ({ value: next }) => RailOrganizeMessage.TypedName({ folder: row.key, value: next }))
        .on('blur', () => (typed === undefined ? undefined : rename))
        .on('keydown', key => (key.key === 'Enter' && typed !== undefined ? rename : undefined))
    }

    const row = (entry: RailRow) => {
      const members = rows.filter(each => each.folder === entry.key).length
      const move = (step: 1 | -1) =>
        entry.section === 'foot'
          ? run('rail.section', { item: entry.key, section: 'foot', index: Math.max(entry.index + step, 0) })
          : run('rail.reorder', { item: entry.folder === '' ? entry.key : entry.folder, index: Math.max(entry.index + step, 0) })
      return h.li
        .key(entry.key)
        .class(entry.folder === '' ? styles.row : classes(styles.row, styles.member))
        .attr('data-rail-row', entry.key)
        .attr('data-rail-kind', entry.kind)
        .attr('data-hidden', String(entry.hidden))
        .attr('data-unavailable', entry.unavailable === '' ? undefined : '')
        .attr('tabindex', '0')
        .attr('aria-label', entry.kind === 'folder' ? `Folder ${entry.title}, ${members} views` : entry.title)
        .draggable({ [dragType]: entry.key }, { effectAllowed: 'move' })
        .dropTarget({ accepts: [dragType], dropEffect: 'move' })
        .on('drop', drop => {
          const key = drop.data[dragType]
          if (key === undefined) return undefined
          const share = drop.height <= 0 ? 0.5 : drop.y / drop.height
          const half = entry.kind === 'folder' && share > 0.25 && share < 0.75 ? 'middle' : share < 0.5 ? 'before' : 'after'
          return RailOrganizeMessage.Dropped({ key, onto: entry.key, half })
        })
        .on(
          'keydown',
          key => {
            if (!key.alt) return undefined
            if (key.key === 'ArrowUp') return move(-1)
            if (key.key === 'ArrowDown') return move(1)
            return undefined
          },
          { preventDefault: false },
        )
        .children(
          h.span.class(classes(styles.handle, gripGlyph)).attr('aria-hidden', 'true'),
          h.span.class(classes(styles.icon, entry.icon)).attr('aria-hidden', 'true'),
          entry.kind === 'folder'
            ? [
                nameField(entry),
                h.span.class(styles.count).children(String(members)),
                h.button
                  .attr('type', 'button')
                  .class(buttonClasses.ghostSm)
                  .attr('data-rail-ungroup', entry.key)
                  .on('click', run('rail.folder.delete', { folder: entry.key }))
                  .children('Ungroup'),
              ]
            : entry.unavailable !== ''
              ? [
                  h.span.class(styles.stack).children(h.span.class(truncate).children(entry.title), h.span.class(styles.reason).children(entry.unavailable)),
                  h.button
                    .attr('type', 'button')
                    .class(buttonClasses.ghostSm)
                    .attr('data-rail-remove', entry.key)
                    .on('click', run('tab.close', { panel: entry.key }))
                    .children('Remove'),
                  switchFor(entry),
                ]
              : [
                  h.span.class(classes(styles.title, truncate)).children(entry.title),
                  folders.length === 0 || entry.section === 'foot' ? null : folderPicker(entry),
                  h.button
                    .attr('type', 'button')
                    .class(buttonClasses.iconSm)
                    .attr('data-rail-move', entry.key)
                    .attr('aria-label', `Move ${entry.title} to the ${otherRailOf(side)} rail`)
                    .attr('data-tip', `Move to the ${otherRailOf(side)} rail`)
                    .on('click', RailOrganizeMessage.Ran({ command: toOtherRail(side, entry.key) }))
                    .children(h.span.class(otherRailOf(side) === 'left' ? iconMasks.arrowLeft : iconMasks.arrowRight).attr('aria-hidden', 'true')),
                  switchFor(entry),
                ],
        )
    }

    return h.div
      .class(styles.page)
      .attr('data-rail-organize', side)
      .children(
        h.div.class(styles.bar).children(
          h.h2.class(styles.railTitle).attr('id', `rail-title-${side}`).children(railName),
          h.button
            .attr('type', 'button')
            .attr('role', 'switch')
            .class(settingStyles.switchTarget)
            .attr('aria-checked', String(h.props.shown))
            .attr('aria-label', `Show the ${side} sidebar`)
            .attr('data-rail-sidebar', side)
            .on('click', run('sidebar.collapse', { side, collapsed: h.props.shown }))
            .children(h.span.class(settingStyles.track).attr('aria-hidden', 'true')),
          h.span.class(styles.grow),
          h.button
            .attr('type', 'button')
            .class(buttonClasses.secondarySm)
            .attr('data-rail-new-folder', side)
            .on('click', run('rail.folder.create', { side, name: '' }))
            .children('New folder'),
          h.button
            .attr('type', 'button')
            .class(buttonClasses.ghostSm)
            .attr('data-rail-reset', side)
            .disabled(!h.props.resettable)
            .on('click', run('rail.reset', { side }))
            .children('Reset to default'),
        ),
        h.ul
          .class(styles.list)
          .attr('aria-labelledby', `rail-title-${side}`)
          .children(rows.filter(entry => entry.section === 'top').map(row)),
        foot.length !== 0 && [
          h.h3.class(styles.heading).attr('id', `rail-bottom-${side}`).children('Bottom'),
          h.ul.class(styles.list).attr('aria-labelledby', `rail-bottom-${side}`).attr('data-rail-section', 'foot').children(foot.map(row)),
        ],
      )
  },
})
