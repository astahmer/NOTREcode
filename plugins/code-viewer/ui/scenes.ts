import { defineScenes } from '@notrecode/ui-scenes/contracts'

/**
 * The code viewer (`plugins/code-viewer/src/ui/viewer.ts`): a panel with no source yet, reading a source, a source that
 * does not resolve, and a thread's changes across four files with the head of `src/server.ts` beside its base — on desktop
 * and on a phone, where the diff is unified, the tree is a drawer and a bottom bar holds the keys.
 *
 * A scene draws the panel without params, so it shows the empty state until the scene runner passes a panel's params
 * (`p.code-viewer.source`); the populated fixtures answer as soon as it does.
 */

const root = '/Users/me/dev/notrecode'

const resolved = {
  root,
  vcs: 'jj',
  source: { _tag: 'ChangeSet', thread: 'th_viewer' },
  base: { changeId: 'kqmzvtpw', commitId: 'a1b2c3d4e5f6', label: 'main', author: 'Ada <ada@example.com>' },
  head: { changeId: 'ozrwlnyu', commitId: 'f6e5d4c3b2a1', label: '@', author: 'Ada <ada@example.com>' },
  files: [
    { path: 'src/server.ts', status: 'modified', additions: 6, deletions: 2, oldPath: null, binary: false },
    { path: 'src/routes/health.ts', status: 'added', additions: 14, deletions: 0, oldPath: null, binary: false },
    { path: 'src/legacy.ts', status: 'deleted', additions: 0, deletions: 31, oldPath: null, binary: false },
    { path: 'README.md', status: 'modified', additions: 2, deletions: 0, oldPath: null, binary: false },
  ],
  truncated: false,
  origin: 'local',
  trusted: true,
  pullRequest: null,
}

const base = `import { serve } from './http.ts'

export const start = (port: number) => {
  const server = serve({ port })
  return server
}
`

const head = `import { serve } from './http.ts'
import { health } from './routes/health.ts'

export const start = (port: number) => {
  const server = serve({ port, routes: [health] })
  server.on('ready', () => console.info('listening', port))
  return server
}
`

const file = (revision: string, text: string) => ({
  operation: 'vcs.file',
  input: { root, revision, path: 'src/server.ts' },
  reply: {
    ok: true as const,
    output: { root, vcs: 'jj', changeId: revision, commitId: revision, path: 'src/server.ts', text, binary: false, truncated: false },
  },
})

const populated = [{ operation: 'vcs.resolveSource', reply: { ok: true as const, output: resolved } }, file('a1b2c3d4e5f6', base), file('f6e5d4c3b2a1', head)]

export default defineScenes({
  plugin: 'code-viewer',
  scenes: [
    { id: 'code-viewer-empty', label: 'A viewer with no source yet', state: 'empty', viewport: 'desktop', fixtures: [] },
    { id: 'code-viewer-loading', label: 'Reading the source', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'code-viewer-error',
      label: 'The revision is not in the repository',
      state: 'error',
      viewport: 'desktop',
      fixtures: [{ operation: 'vcs.resolveSource', reply: { ok: false, error: 'VcsRevisionNotFound: no revision named feature-x' } }],
    },
    { id: 'code-viewer-populated', label: 'Changes to four files, one beside its base', state: 'populated', viewport: 'desktop', fixtures: populated },
    { id: 'code-viewer-phone', label: 'The viewer on a phone: unified, the tree a drawer', state: 'phone', viewport: 'phone', fixtures: populated },
    {
      id: 'code-viewer-phone-diff',
      label: 'A modified file’s unified patch on a phone: deleted lines are red',
      state: 'phone',
      viewport: 'phone',
      fixtures: populated,
    },
  ],
})
