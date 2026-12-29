import { Schema } from 'effect'
import { PullRequestFileStatus } from '../../domain/pull-request-files.ts'

export interface FileTreeInput {
  readonly path: string
  readonly previousPath: string | null
  readonly status: PullRequestFileStatus
}

// oxlint-disable-next-line antislop/no-export-bag -- the file tree domain: the detail panel and views, file tree state and tree tests share file encoding, keys, titles, statuses, tree building and row helpers
export const encodeFileTreeFiles = (files: ReadonlyArray<FileTreeInput>): string =>
  JSON.stringify(files.map(file => [file.path, file.previousPath, file.status]))

const decodeEncodedFiles = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(Schema.Tuple([Schema.String, Schema.NullOr(Schema.String), PullRequestFileStatus]))),
)

export const decodeFileTreeFiles = (encoded: string): ReadonlyArray<FileTreeInput> =>
  decodeEncodedFiles(encoded).map(([path, previousPath, status]) => ({ path, previousPath, status }))

interface FileTreeFileNode {
  readonly kind: 'file'
  readonly key: string
  readonly path: string
  readonly name: string
  readonly depth: number
  readonly parentKey: string | null
  readonly file: FileTreeInput
}

interface FileTreeFolderNode {
  readonly kind: 'folder'
  readonly key: string
  readonly path: string
  readonly name: string
  readonly depth: number
  readonly parentKey: string | null
  readonly children: ReadonlyArray<FileTreeNode>
}

export type FileTreeNode = FileTreeFileNode | FileTreeFolderNode

type FileTreeFolderRow = Omit<FileTreeFolderNode, 'children'> & { readonly open: boolean }

export type FileTreeRow = FileTreeFileNode | FileTreeFolderRow

interface DraftFolder {
  readonly kind: 'folder'
  readonly segment: string
  readonly path: string
  readonly children: Array<DraftNode>
}

interface DraftFile {
  readonly kind: 'file'
  readonly file: FileTreeInput
}

type DraftNode = DraftFolder | DraftFile

export const fileTreeFileKeyOf = (path: string): string => `file:${path}`

const fileTreeFolderKeyOf = (path: string): string => `folder:${path}`

export const fileTreeFileTitleOf = (file: Pick<FileTreeInput, 'path' | 'previousPath'>): string =>
  file.previousPath === null ? file.path : `${file.previousPath} → ${file.path}`

interface FileTreeStatusText {
  readonly added?: string
  readonly modified?: string
  readonly removed?: string
  readonly renamed?: string
  readonly copied?: string
  readonly unchanged?: string
}

const statusLetters: FileTreeStatusText = {
  added: 'A',
  removed: 'D',
  renamed: 'R',
  copied: 'C',
}

const statusWords: FileTreeStatusText = {
  added: 'Added',
  removed: 'Removed',
  renamed: 'Renamed',
  copied: 'Copied',
}

export const fileTreeStatusOf = (status: PullRequestFileStatus): { readonly letter: string; readonly word: string } | null => {
  const letter = statusLetters[status]
  const word = statusWords[status]
  return letter === undefined || word === undefined ? null : { letter, word }
}

// oxlint-disable-next-line notrecode/no-module-state -- an immutable empty default; nothing adds to it and a fresh copy loses nothing
const EMPTY_CLOSED: ReadonlySet<string> = new Set()

export const fileTreeOf = (files: ReadonlyArray<FileTreeInput>): ReadonlyArray<FileTreeNode> => {
  const root: Array<DraftNode> = []
  const folders = new Map<string, DraftFolder>()
  for (const file of files) {
    const segments = file.path.split('/')
    const folderSegments = segments.slice(0, -1)
    let prefix = ''
    let parentChildren = root
    for (const segment of folderSegments) {
      const path = prefix === '' ? segment : `${prefix}/${segment}`
      let folder = folders.get(path)
      if (folder === undefined) {
        folder = { kind: 'folder', segment, path, children: [] }
        folders.set(path, folder)
        parentChildren.push(folder)
      }
      prefix = path
      parentChildren = folder.children
    }
    parentChildren.push({ kind: 'file', file })
  }
  const build = (drafts: ReadonlyArray<DraftNode>, depth: number, parentKey: string | null): ReadonlyArray<FileTreeNode> =>
    drafts.flatMap((draft): ReadonlyArray<FileTreeNode> => {
      if (draft.kind === 'file') {
        const name = draft.file.path.split('/').at(-1) ?? draft.file.path
        return [
          {
            kind: 'file' as const,
            key: fileTreeFileKeyOf(draft.file.path),
            path: draft.file.path,
            name,
            depth,
            parentKey,
            file: draft.file,
          },
        ]
      }
      const chain: Array<DraftFolder> = [draft]
      let last = draft
      while (last.children.length === 1 && last.children[0]?.kind === 'folder') {
        last = last.children[0]
        chain.push(last)
      }
      const key = fileTreeFolderKeyOf(last.path)
      return [
        {
          kind: 'folder' as const,
          key,
          path: last.path,
          name: chain.map(each => each.segment).join('/'),
          depth,
          parentKey,
          children: build(last.children, depth + 1, key),
        },
      ]
    })
  return build(root, 0, null)
}

export const fileTreeRowsOf = (nodes: ReadonlyArray<FileTreeNode>, closedFolders: ReadonlySet<string> = EMPTY_CLOSED): ReadonlyArray<FileTreeRow> => {
  const rows: Array<FileTreeRow> = []
  const visit = (items: ReadonlyArray<FileTreeNode>) => {
    for (const node of items) {
      if (node.kind === 'file') {
        rows.push(node)
        continue
      }
      const open = !closedFolders.has(node.path)
      rows.push({
        kind: 'folder',
        key: node.key,
        path: node.path,
        name: node.name,
        depth: node.depth,
        parentKey: node.parentKey,
        open,
      })
      if (open) {
        visit(node.children)
      }
    }
  }
  visit(nodes)
  return rows
}

export const fileTreeFolderPathsOf = (nodes: ReadonlyArray<FileTreeNode>): ReadonlyArray<string> =>
  nodes.flatMap(node => (node.kind === 'folder' ? [node.path, ...fileTreeFolderPathsOf(node.children)] : []))
