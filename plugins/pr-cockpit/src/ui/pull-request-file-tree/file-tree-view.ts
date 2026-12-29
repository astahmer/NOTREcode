import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { phoneTargets } from '@notrecode/web-plugin/design'
import { closeButton, dialogClasses } from '@notrecode/web-plugin/dialog-chrome'
import { iconMasks } from '@notrecode/web-plugin/icons'
import type { View } from '@effect/ui'
import { Dialog } from '@effect/ui-kit'
import { Schema } from 'effect'
import { css } from '@notrecode/design/css'
import { PullRequestDetailPanelMessage } from '../pull-request-detail/pull-request-detail-panel-message.ts'
import { commentCountLabel } from '../pull-request-review/review-thread-view.ts'
import type { ReviewH } from '../pull-request-review/review-context.ts'
import { decodeFileTreeFiles, fileTreeFileTitleOf, fileTreeFolderPathsOf, fileTreeOf, fileTreeRowsOf, fileTreeStatusOf } from './file-tree.ts'
import type { FileTreeInput, FileTreeRow } from './file-tree.ts'
import { fileTreeNearestVisibleKeyOf } from './file-tree-state.ts'
import { FileTreeRowRef, FileTreeToggleRef } from './file-tree-refs.ts'
import { fileTreeLayerWidth } from './file-tree-width.ts'

export const FILE_TREE_DIALOG_ID = 'pull-request-file-tree'

const styles = {
  buttonIcon: css.class({ marginRight: 0.5 }),
  toggle: css.class({ '&[aria-pressed="true"]': { backgroundColor: 'bg-hover', color: 'fg' } }),
  layer: css.class({
    flex: '0 0 auto',
    minWidth: 0,
    alignSelf: 'flex-start',
    position: 'sticky',
    top: 'var(--pr-file-tree-top, 54px)',
    maxHeight: 'calc(100dvh - var(--pr-file-tree-top, 54px) - 100px)',
    display: 'flex',
    flexDirection: 'column',
  }),
  dialogLayer: css.class({
    '&[data-pr-file-tree-layer]': {
      alignItems: 'stretch',
      justifyContent: 'flex-end',
      padding: 0,
    },
  }),
  backdrop: css.class({
    '&[data-pr-file-tree-backdrop]': {
      position: 'fixed',
      inset: 0,
    },
  }),
  sheet: css.class({
    '&[data-pr-file-tree-sheet]': {
      boxSizing: 'border-box',
      width: 'min(22rem, 88vw)',
      maxWidth: 'none',
      height: '100dvh',
      maxHeight: '100dvh',
      gap: 0,
      paddingBlock: 1,
      paddingInline: 2,
      borderWidth: 0,
      borderLeftWidth: '1px',
      borderLeftStyle: 'solid',
      borderLeftColor: 'border',
      borderRadius: 0,
      backgroundColor: 'bg',
      color: 'fg',
      $raw: { boxShadow: '-8px 0 24px rgb(0 0 0 / 0.16)' },
      overflowY: 'hidden',
      overscrollBehavior: 'contain',
    },
  }),
  pane: css.class({
    display: 'flex',
    flexDirection: 'column',
    boxSizing: 'border-box',
    width: '100%',
    minWidth: 0,
    minHeight: 0,
    maxHeight: '100%',
    overflow: 'hidden',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg',
    fontSize: 'xs',
  }),
  dialogPane: css.class({
    display: 'flex',
    flexDirection: 'column',
    boxSizing: 'border-box',
    flex: '1 1 auto',
    width: '100%',
    height: '100%',
    minWidth: 0,
    minHeight: 0,
    overflow: 'hidden',
    color: 'fg',
    fontSize: 'xs',
  }),
  head: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    flex: 'none',
    minHeight: '32px',
    paddingBlock: 0.25,
    paddingInline: 0.75,
    fontSize: 'xs',
    fontWeight: 'medium',
    color: 'fg',
    phone: { minHeight: '44px' },
  }),
  headTitle: css.class({ margin: 0, fontWeight: 'medium' }),
  headCount: css.class({ color: 'fg-subtle', fontWeight: 'normal', fontVariantNumeric: 'tabular-nums' }),
  foldAll: css.class({ marginLeft: 'auto', flex: 'none' }),
  close: css.class({ flex: 'none', display: 'inline-flex', alignItems: 'center' }),
  body: css.class({
    display: 'flex',
    flexDirection: 'column',
    flex: '1 1 auto',
    minHeight: 0,
    overflowY: 'auto',
    overscrollBehavior: 'contain',
    paddingBlock: 0.25,
    paddingInline: 0.25,
    outline: 'none',
  }),
  row: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    boxSizing: 'border-box',
    width: '100%',
    minWidth: 0,
    minHeight: '28px',
    paddingBlock: 0.25,
    paddingRight: 0.75,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    fontFamily: 'sans',
    fontSize: 'xs',
    textAlign: 'start',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    phone: { minHeight: '44px' },
    '&:focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
    '&[aria-current="true"]': { backgroundColor: 'accent-subtle', color: 'accent-ink' },
  }),
  glyph: css.class({
    flex: 'none',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '14px',
    height: '14px',
    color: 'fg-subtle',
    transform: 'translateY(-0.5px)',
    '& > span': { width: '14px', height: '14px' },
  }),
  name: css.class({
    flex: '1 1 auto',
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  }),
  fileIcon: css.class({ width: '13px', height: '13px' }),
  meta: css.class({
    flex: 'none',
    display: 'grid',
    gridTemplateColumns: '2.5rem 0.875rem 0.875rem',
    alignItems: 'center',
    justifyItems: 'end',
    columnGap: 0.5,
    color: 'fg-subtle',
    fontSize: '2xs',
    fontVariantNumeric: 'tabular-nums',
  }),
  count: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.25, minWidth: 0, color: 'fg-subtle' }),
  commentIcon: css.class({ width: '11px', height: '11px', color: 'fg-subtle' }),
  viewed: css.class({ display: 'inline-flex', flex: 'none', alignItems: 'center' }),
  viewedIcon: css.class({ width: '12px', height: '12px', color: 'success-ink' }),
  status: css.class({ fontWeight: 'medium' }),
  statusAdded: css.class({ color: 'success-ink' }),
  statusRemoved: css.class({ color: 'danger-ink' }),
  statusMoved: css.class({ color: 'accent-ink' }),
  announced: css.class({
    position: 'absolute',
    width: '1px',
    height: '1px',
    margin: 0,
    padding: 0,
    overflow: 'hidden',
    clipPath: 'inset(50%)',
    whiteSpace: 'nowrap',
  }),
  foot: css.class({
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 0.75,
    flex: 'none',
    paddingBlock: 0.5,
    paddingInline: 0.75,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    color: 'fg-muted',
    fontSize: 'xs',
  }),
  footText: css.class({ margin: 0, flex: '1 1 auto', minWidth: 0, overflowWrap: 'anywhere' }),
  footIncomplete: css.class({ flexBasis: '100%', margin: 0, minWidth: 0, overflowWrap: 'anywhere' }),
}

const closeDrawer = () => PullRequestDetailPanelMessage.ClosedFileTreeDrawer({ restoreFocus: true })

const decodePathList = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)))
const decodeCounts = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.Tuple([Schema.String, Schema.Int, Schema.Boolean]))))

const statusClassOf = (status: ReturnType<typeof fileTreeStatusOf>): string => {
  if (status === null) {
    return ''
  }
  switch (status.word) {
    case 'Added':
      return styles.statusAdded
    case 'Removed':
      return styles.statusRemoved
    default:
      return styles.statusMoved
  }
}

interface TreeKeyPayload {
  readonly key: string
  readonly composing: boolean
  readonly ctrl: boolean
  readonly alt: boolean
  readonly meta: boolean
  readonly shift: boolean
}

const rowKeyDown = (row: FileTreeRow, rows: ReadonlyArray<FileTreeRow>, payload: TreeKeyPayload): PullRequestDetailPanelMessage | undefined => {
  if (payload.composing || payload.ctrl || payload.alt || payload.meta || payload.shift) {
    return undefined
  }
  const index = rows.findIndex(each => each.key === row.key)
  switch (payload.key) {
    case 'ArrowDown': {
      const next = rows[index + 1]
      return next === undefined ? PullRequestDetailPanelMessage.CompletedFocusFileTree() : PullRequestDetailPanelMessage.MovedFileTreeFocus({ key: next.key })
    }
    case 'ArrowUp': {
      const previous = rows[index - 1]
      return previous === undefined
        ? PullRequestDetailPanelMessage.CompletedFocusFileTree()
        : PullRequestDetailPanelMessage.MovedFileTreeFocus({ key: previous.key })
    }
    case 'Home': {
      const first = rows[0]
      return first === undefined ? PullRequestDetailPanelMessage.CompletedFocusFileTree() : PullRequestDetailPanelMessage.MovedFileTreeFocus({ key: first.key })
    }
    case 'End': {
      const last = rows.at(-1)
      return last === undefined ? PullRequestDetailPanelMessage.CompletedFocusFileTree() : PullRequestDetailPanelMessage.MovedFileTreeFocus({ key: last.key })
    }
    case 'Enter':
    case ' ':
      return row.kind === 'file'
        ? PullRequestDetailPanelMessage.ChoseFileInTree({ path: row.path, key: row.key })
        : PullRequestDetailPanelMessage.ToggledFileTreeFolder({ path: row.path, open: !row.open, activeKey: row.key })
    case 'ArrowRight': {
      if (row.kind !== 'folder') {
        return PullRequestDetailPanelMessage.CompletedFocusFileTree()
      }
      if (!row.open) {
        return PullRequestDetailPanelMessage.ToggledFileTreeFolder({ path: row.path, open: true, activeKey: row.key })
      }
      const child = rows[index + 1]
      return child !== undefined && child.parentKey === row.key
        ? PullRequestDetailPanelMessage.MovedFileTreeFocus({ key: child.key })
        : PullRequestDetailPanelMessage.CompletedFocusFileTree()
    }
    case 'ArrowLeft': {
      if (row.kind === 'folder' && row.open) {
        return PullRequestDetailPanelMessage.ToggledFileTreeFolder({ path: row.path, open: false, activeKey: row.key })
      }
      const parent = row.parentKey === null ? undefined : rows.find(each => each.key === row.parentKey)
      return parent === undefined
        ? PullRequestDetailPanelMessage.CompletedFocusFileTree()
        : PullRequestDetailPanelMessage.MovedFileTreeFocus({ key: parent.key })
    }
    default:
      return undefined
  }
}

export const FileTreeButton = (h: ReviewH, options: { readonly pressed: boolean; readonly dialog?: boolean }) =>
  h.button
    .attr('type', 'button')
    .class(`${buttonClasses.ghostSm} ${phoneTargets} ${styles.toggle}`)
    .ref(FileTreeToggleRef)
    .attr('data-pr-file-tree-toggle', '')
    .attr('aria-pressed', String(options.pressed))
    .attr('aria-haspopup', options.dialog === true ? 'dialog' : undefined)
    .attr('aria-controls', FILE_TREE_DIALOG_ID)
    .attr('data-tip', options.pressed ? 'Hide file tree' : 'Show file tree')
    .attr('aria-description', options.pressed ? 'Hide the changed files tree' : 'Show a tree of the changed files beside the diff')
    .on(
      'keydown',
      ({ key, repeat, composing }) =>
        composing || (key !== 'Enter' && key !== ' ') || !repeat ? undefined : PullRequestDetailPanelMessage.CompletedFocusFileTree(),
      { preventDefault: true },
    )
    .on('click', PullRequestDetailPanelMessage.ToggledFileTree())
    .children(h.span.class(`${iconMasks.folder} ${styles.buttonIcon}`).attr('aria-hidden', 'true'), 'File tree')

interface TreeRenderData {
  readonly files: ReadonlyArray<FileTreeInput>
  readonly rows: ReadonlyArray<FileTreeRow>
  readonly allOpen: boolean
  readonly folders: ReadonlyArray<string>
  readonly counts: ReadonlyMap<string, { readonly commentCount: number; readonly hasMoreComments: boolean }>
  readonly viewedPaths: ReadonlySet<string>
  readonly tabStopKey: string | null
  readonly chosenPath: string
  readonly hiddenCount: number
  readonly hiddenText: string
  readonly incompleteText: string | null
}

const renderTreePanel = (
  h: ReviewH,
  data: TreeRenderData,
  activeKey: string,
  dialog: {
    readonly initialFocus: View.Part<string, [], never>
    readonly title: <B extends View.PartTarget<'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6'>>(element: B) => ReturnType<B['attr']>
  } | null,
) => {
  const { files, rows, allOpen, folders, counts, viewedPaths, tabStopKey, chosenPath, hiddenCount, hiddenText, incompleteText } = data
  const focus = <B extends View.PartTarget<string>>(builder: B): B | ReturnType<B['attr']> => (dialog === null ? builder : dialog.initialFocus(builder))
  const onFoldAll = () => {
    const opening = !allOpen
    const nextClosed = new Set(opening ? [] : folders)
    const nextRows = fileTreeRowsOf(fileTreeOf(files), nextClosed)
    const preferred = activeKey === '' ? null : activeKey
    const kept = preferred === null ? null : nextRows.some(row => row.key === preferred) ? preferred : fileTreeNearestVisibleKeyOf(nextRows, preferred)
    return PullRequestDetailPanelMessage.FoldedAllFileTreeFolders({
      open: opening,
      folders: [...folders],
      activeKey: kept,
    })
  }
  const title = h.h2.class(styles.headTitle).children('Files')
  const close =
    dialog === null
      ? null
      : rows.length === 0
        ? focus(closeButton(h, { onPress: closeDrawer(), label: 'Close file tree' }))
        : closeButton(h, { onPress: closeDrawer(), label: 'Close file tree' })
  return h.aside
    .class(dialog === null ? styles.pane : styles.dialogPane)
    .attr('aria-label', 'Changed files tree')
    .children(
      h.div.class(styles.head).children(
        dialog === null ? title : dialog.title(title),
        h.span.class(styles.headCount).attr('data-pr-tree-count', String(files.length)).children(String(files.length)),
        h.button
          .attr('type', 'button')
          .class(`${buttonClasses.ghostXs} ${phoneTargets} ${styles.foldAll}`)
          .attr('data-pr-tree-fold-all', '')
          .attr('data-tip', allOpen ? 'Fold all folders' : 'Open all folders')
          .disabled(folders.length === 0)
          .on('click', onFoldAll)
          .children(allOpen ? 'Fold all' : 'Open all'),
        close !== null && h.span.class(styles.close).children(close),
      ),
      h.div
        .class(styles.body)
        .attr('role', 'tree')
        .attr('aria-label', 'Changed files')
        .children(
          rows.map(row => {
            if (row.kind === 'folder') {
              const element = h.div
                .key(row.key)
                .class(styles.row)
                .ref(FileTreeRowRef.at(row.key))
                .style({ paddingInlineStart: `${8 + row.depth * 12}px` })
                .attr('role', 'treeitem')
                .attr('aria-level', String(row.depth + 1))
                .attr('aria-expanded', String(row.open))
                .attr('tabindex', row.key === tabStopKey ? '0' : '-1')
                .attr('data-pr-tree-folder', row.path)
                .attr('data-tip', row.path)
                .on('focus', () => PullRequestDetailPanelMessage.FocusedFileTreeRow({ key: row.key }))
                .on('blur', () => PullRequestDetailPanelMessage.BlurredFileTreeRow())
                .on('click', () =>
                  PullRequestDetailPanelMessage.ToggledFileTreeFolder({
                    path: row.path,
                    open: !row.open,
                    activeKey: row.key,
                  }),
                )
                .on('keydown', payload => rowKeyDown(row, rows, payload), { preventDefault: true })
                .children(
                  h.span
                    .class(styles.glyph)
                    .attr('aria-hidden', 'true')
                    .children(h.span.class(row.open ? iconMasks.chevronDown : iconMasks.chevron)),
                  h.span.class(styles.name).children(row.name),
                )
              return dialog !== null && row.key === tabStopKey ? focus(element) : element
            }
            const file = row.file
            const status = fileTreeStatusOf(file.status)
            const count = counts.get(file.path)
            const total = count?.commentCount ?? 0
            const hasMore = count?.hasMoreComments ?? false
            const viewed = viewedPaths.has(file.path)
            const title = fileTreeFileTitleOf(file)
            const element = h.div
              .key(row.key)
              .class(styles.row)
              .ref(FileTreeRowRef.at(row.key))
              .style({ paddingInlineStart: `${8 + row.depth * 12}px` })
              .attr('role', 'treeitem')
              .attr('aria-level', String(row.depth + 1))
              .attr('aria-current', chosenPath === file.path ? 'true' : undefined)
              .attr('tabindex', row.key === tabStopKey ? '0' : '-1')
              .attr('data-pr-tree-file', file.path)
              .attr('data-tip', title)
              .on('focus', () => PullRequestDetailPanelMessage.FocusedFileTreeRow({ key: row.key }))
              .on('blur', () => PullRequestDetailPanelMessage.BlurredFileTreeRow())
              .on('click', () => PullRequestDetailPanelMessage.ChoseFileInTree({ path: file.path, key: row.key }))
              .on('keydown', payload => rowKeyDown(row, rows, payload), { preventDefault: true })
              .children(
                h.span
                  .class(styles.glyph)
                  .attr('aria-hidden', 'true')
                  .children(h.span.class(`${iconMasks.file} ${styles.fileIcon}`)),
                h.span.class(styles.name).children(row.name),
                h.span
                  .class(styles.meta)
                  .attr('data-pr-tree-meta', '')
                  .children(
                    total > 0
                      ? h.span
                          .class(styles.count)
                          .attr('data-pr-tree-comments', String(total))
                          .attr('data-pr-tree-comments-more', String(hasMore))
                          .children(
                            h.span.class(`${iconMasks.chat} ${styles.commentIcon}`).attr('aria-hidden', 'true'),
                            h.span.attr('aria-hidden', 'true').children(`${total}${hasMore ? '+' : ''}`),
                            h.span.class(styles.announced).children(commentCountLabel(total, hasMore)),
                          )
                      : h.span,
                    viewed
                      ? h.span
                          .class(styles.viewed)
                          .attr('data-pr-tree-viewed', '')
                          .children(
                            h.span.class(`${iconMasks.check} ${styles.viewedIcon}`).attr('aria-hidden', 'true'),
                            h.span.class(styles.announced).children('Viewed'),
                          )
                      : h.span,
                    status !== null
                      ? h.span
                          .class(`${styles.status} ${statusClassOf(status)}`)
                          .attr('data-pr-tree-status', file.status)
                          .children(h.span.attr('aria-hidden', 'true').children(status.letter), h.span.class(styles.announced).children(status.word))
                      : h.span,
                  ),
              )
            return dialog !== null && row.key === tabStopKey ? focus(element) : element
          }),
        ),
      (hiddenCount > 0 || incompleteText !== null) &&
        h.div
          .class(styles.foot)
          .attr('data-pr-tree-foot', '')
          .children(
            hiddenCount > 0 && h.p.class(styles.footText).children(hiddenText),
            hiddenCount > 0 &&
              h.button
                .attr('type', 'button')
                .class(`${buttonClasses.ghostXs} ${phoneTargets}`)
                .attr('data-pr-tree-test-files-show', '')
                .on('click', PullRequestDetailPanelMessage.ShowedFileTreeTestFiles())
                .children('Show'),
            incompleteText !== null && h.p.class(styles.footIncomplete).attr('data-pr-tree-incomplete', '').children(incompleteText),
          ),
    )
}

const renderFileTree = (
  h: ReviewH,
  _key: string,
  filesKey: string,
  foldsKey: string,
  countsKey: string,
  viewedKey: string,
  activeKey: string,
  chosenPath: string,
  drawerKey: string,
  hiddenCount: number,
  hiddenText: string,
  incompleteText: string,
) => {
  const files = decodeFileTreeFiles(filesKey)
  const closedFolders = new Set(decodePathList(foldsKey))
  const counts = new Map(decodeCounts(countsKey).map(([path, commentCount, hasMoreComments]) => [path, { commentCount, hasMoreComments }] as const))
  const viewedPaths = new Set(decodePathList(viewedKey))
  const drawer = drawerKey === '1'
  const nodes = fileTreeOf(files)
  const folders = fileTreeFolderPathsOf(nodes)
  const rows = fileTreeRowsOf(nodes, closedFolders)
  const allOpen = folders.every(path => !closedFolders.has(path))
  const visibleActive = activeKey !== '' && rows.some(row => row.key === activeKey) ? activeKey : null
  const tabStopKey = visibleActive ?? rows[0]?.key ?? null
  const data: TreeRenderData = {
    files,
    rows,
    allOpen,
    folders,
    counts,
    viewedPaths,
    tabStopKey,
    chosenPath,
    hiddenCount,
    hiddenText,
    incompleteText: incompleteText === '' ? null : incompleteText,
  }
  if (!drawer) {
    return h.div
      .key('file-tree-layer')
      .class(`${styles.layer} ${fileTreeLayerWidth}`)
      .attr('data-pr-file-tree', '')
      .children(renderTreePanel(h, data, activeKey, null))
  }
  return Dialog(h, {
    key: FILE_TREE_DIALOG_ID,
    props: { open: true, id: FILE_TREE_DIALOG_ID, finalFocus: false },
    onEmit: { RequestedOpen: () => undefined, RequestedClose: () => closeDrawer(), Settled: () => undefined },
    view: kitDialog =>
      h.div.attr('data-pr-file-tree', '').children(
        kitDialog.portal(h.dialog)?.children(
          kitDialog.backdrop(h.div.class(`${dialogClasses.backdrop} ${styles.backdrop}`).attr('data-pr-file-tree-backdrop', '')),
          kitDialog.viewport(h.div.class(`${dialogClasses.layer} ${styles.dialogLayer}`).attr('data-pr-file-tree-layer', '')).children(
            kitDialog.popup(h.div.class(`${dialogClasses.sheet} ${styles.sheet}`).attr('data-pr-file-tree-sheet', '')).children(
              renderTreePanel(h, data, activeKey, {
                initialFocus: kitDialog.initialFocus,
                title: kitDialog.title,
              }),
            ),
          ),
        ),
      ),
  })
}

export interface FileTreePaneOptions {
  readonly filesKey: string
  readonly foldsKey: string
  readonly countsKey: string
  readonly viewedKey: string
  readonly activeKey: string
  readonly chosenPath: string
  readonly drawer: boolean
  readonly hiddenCount: number
  readonly hiddenText: string
  readonly incompleteText?: string | null
}

export const FileTreePane = (h: ReviewH, options: FileTreePaneOptions) =>
  h.lazy(
    renderFileTree,
    'file-tree',
    options.filesKey,
    options.foldsKey,
    options.countsKey,
    options.viewedKey,
    options.activeKey,
    options.chosenPath,
    options.drawer ? '1' : '0',
    options.hiddenCount,
    options.hiddenText,
    options.incompleteText ?? '',
  )
