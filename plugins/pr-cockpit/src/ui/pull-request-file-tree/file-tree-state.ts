import { Schema } from 'effect'
import { fileTreeOf, fileTreeRowsOf } from './file-tree.ts'
import type { FileTreeInput, FileTreeRow } from './file-tree.ts'

export const FileTreeState = Schema.Struct({
  folds: Schema.Record(Schema.String, Schema.Boolean),
  activeKey: Schema.NullOr(Schema.String),
  chosenPath: Schema.NullOr(Schema.String),
  drawerOpen: Schema.Boolean,
  compact: Schema.Boolean,
  focused: Schema.Boolean,
})
export type FileTreeState = typeof FileTreeState.Type

export const initialFileTreeState: FileTreeState = {
  folds: {},
  activeKey: null,
  chosenPath: null,
  drawerOpen: false,
  compact: false,
  focused: false,
}

// oxlint-disable-next-line antislop/no-export-bag -- the file tree state seam: the detail panel and views, commits view and file tree tests share its state schema, rows, folds, normalization and visibility helpers
export const forgottenFileTreeState = (state: FileTreeState): FileTreeState => ({
  folds: {},
  activeKey: null,
  chosenPath: null,
  drawerOpen: false,
  compact: state.compact,
  focused: false,
})

export const closedFoldersOf = (folds: Readonly<Record<string, boolean>>): ReadonlySet<string> =>
  new Set(
    Object.entries(folds)
      .filter(([, open]) => !open)
      .map(([path]) => path),
  )

export const fileTreeRowsFor = (files: ReadonlyArray<FileTreeInput>, folds: Readonly<Record<string, boolean>>): ReadonlyArray<FileTreeRow> =>
  fileTreeRowsOf(fileTreeOf(files), closedFoldersOf(folds))

const pathOfRowKey = (key: string): string =>
  key.startsWith('folder:') ? key.slice('folder:'.length) : key.startsWith('file:') ? key.slice('file:'.length) : key

export const sameFileTreeFiles = (left: ReadonlyArray<FileTreeInput>, right: ReadonlyArray<FileTreeInput>): boolean =>
  left === right ||
  (left.length === right.length &&
    left.every((file, index) => {
      const other = right[index]
      return file === other || (file.path === other?.path && file.previousPath === other.previousPath && file.status === other.status)
    }))

export const fileTreeNearestVisibleKeyOf = (
  rows: ReadonlyArray<FileTreeRow>,
  preferredKey: string | null,
  previousRows?: ReadonlyArray<FileTreeRow>,
): string | null => {
  if (preferredKey === null) {
    return rows[0]?.key ?? null
  }
  if (rows.some(row => row.key === preferredKey)) {
    return preferredKey
  }
  const path = pathOfRowKey(preferredKey)
  let closedFolder: FileTreeRow | undefined
  for (const row of rows) {
    if (row.kind !== 'folder' || row.open) {
      continue
    }
    if (path === row.path || path.startsWith(`${row.path}/`)) {
      if (closedFolder === undefined || row.path.length > closedFolder.path.length) {
        closedFolder = row
      }
    }
  }
  if (closedFolder !== undefined) {
    return closedFolder.key
  }
  if (previousRows !== undefined) {
    const surviving = new Set(rows.map(row => row.key))
    const previousIndex = previousRows.findIndex(row => row.key === preferredKey)
    if (previousIndex !== -1) {
      for (let index = previousIndex + 1; index < previousRows.length; index += 1) {
        const key = previousRows[index]?.key
        if (key !== undefined && surviving.has(key)) {
          return key
        }
      }
      for (let index = previousIndex - 1; index >= 0; index -= 1) {
        const key = previousRows[index]?.key
        if (key !== undefined && surviving.has(key)) {
          return key
        }
      }
    }
  }
  return rows[0]?.key ?? null
}

export interface NormalizedFileTree {
  readonly state: FileTreeState
  readonly focusKey: string | null
}

export interface FileTreeFilesBefore {
  readonly files: ReadonlyArray<FileTreeInput>
  readonly folds: Readonly<Record<string, boolean>>
}

export const normalizedFileTree = (state: FileTreeState, files: ReadonlyArray<FileTreeInput>, before?: FileTreeFilesBefore): NormalizedFileTree => {
  if (state.activeKey === null && state.chosenPath === null) {
    return { state, focusKey: null }
  }
  const rows = fileTreeRowsFor(files, state.folds)
  const activeKey =
    state.activeKey === null
      ? null
      : rows.some(row => row.key === state.activeKey)
        ? state.activeKey
        : fileTreeNearestVisibleKeyOf(rows, state.activeKey, before === undefined ? undefined : fileTreeRowsFor(before.files, before.folds))
  const chosenPath = state.chosenPath !== null && files.some(file => file.path === state.chosenPath) ? state.chosenPath : null
  const activeChanged = activeKey !== state.activeKey
  if (!activeChanged && chosenPath === state.chosenPath) {
    return { state, focusKey: null }
  }
  return {
    state: { ...state, activeKey, chosenPath },
    focusKey: activeChanged && state.focused ? activeKey : null,
  }
}

export const toggledFileTreeFolder = (state: FileTreeState, path: string, open: boolean, activeKey: string): FileTreeState => ({
  ...state,
  folds: { ...state.folds, [path]: open },
  activeKey,
})

export const foldedAllFileTreeFolders = (state: FileTreeState, open: boolean, folders: ReadonlyArray<string>, activeKey: string | null): FileTreeState => {
  const folds = { ...state.folds }
  for (const path of folders) {
    folds[path] = open
  }
  return { ...state, folds, activeKey: activeKey ?? state.activeKey }
}

export const fileTreeShownIn = (state: FileTreeState, settings: { readonly showFileTree: boolean }): boolean =>
  state.compact ? state.drawerOpen : settings.showFileTree
