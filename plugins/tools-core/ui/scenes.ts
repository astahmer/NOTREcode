import { defineScenes } from '@notrecode/ui-scenes/contracts'

/**
 * The Files panel (`plugins/tools-core/src/ui/files.ts`): an empty workspace, the first listing in flight, a refused
 * listing, and a workspace whose root holds folders, an ignored dependency folder and files, with `retry.ts` open at
 * line 5 — on a desktop and on a phone. Editing and the save conflict are a press away from this state; their proof is
 * `files-panel.effect.test.ts` and the recorded captures `features.json` names.
 */

const root = {
  path: '.',
  entries: [
    { name: 'node_modules', kind: 'directory' as const, ignored: true },
    { name: 'src', kind: 'directory' as const, ignored: false },
    { name: 'test', kind: 'directory' as const, ignored: false },
    { name: 'README.md', kind: 'file' as const, ignored: false },
    { name: 'package.json', kind: 'file' as const, ignored: false },
    { name: 'retry.ts', kind: 'file' as const, ignored: false },
  ],
  total: 6,
  truncated: false,
}

const text = [
  "import { Effect, Schedule } from 'effect'",
  "import { upload } from './src/upload.ts'",
  '',
  '/** How long a dropped upload waits before its next try, doubling up to a minute. */',
  "const backoff = Schedule.exponential('500 millis').pipe(Schedule.upTo('1 minute'))",
  '',
  '/**',
  ' * Uploads one file, retrying a dropped connection: the queue keeps the path, the workspace',
  ' * keeps the file, so a retry never reads a half-written copy.',
  ' */',
  'export const uploadWithRetry = (path: string) =>',
  '  upload(path).pipe(',
  "    Effect.retry({ schedule: backoff, while: error => error._tag === 'ConnectionDropped' }),",
  "    Effect.withSpan('upload retry', { attributes: { path } }),",
  '  )',
  '',
].join('\n')

const list = (output: typeof root) => ({ operation: 'fs.list', reply: { ok: true as const, output } })

/** The thread's change against its base: retry.ts gained its backoff and lost a fixed delay, src/upload.ts is new. */
const threadDiff = {
  operation: 'reviews.threadDiff',
  reply: {
    ok: true as const,
    output: {
      threadId: 'scene-thread',
      base: 'zzzzzzzz',
      source: 'jj',
      files: [
        {
          path: 'retry.ts',
          oldPath: null,
          status: 'modified',
          additions: 2,
          deletions: 1,
          binary: false,
          hunkHash: 'f1',
          viewed: false,
          hunks: [
            {
              header: '@@ -2,4 +2,5 @@',
              oldStart: 2,
              oldLines: 4,
              newStart: 2,
              newLines: 5,
              lines: [
                { kind: 'context', text: "import { upload } from './src/upload.ts'", oldLine: 2, newLine: 2 },
                { kind: 'context', text: '', oldLine: 3, newLine: 3 },
                { kind: 'delete', text: "const delay = Schedule.spaced('1 second')", oldLine: 4, newLine: null },
                { kind: 'add', text: '/** How long a dropped upload waits before its next try, doubling up to a minute. */', oldLine: null, newLine: 4 },
                { kind: 'add', text: "const backoff = Schedule.exponential('500 millis').pipe(Schedule.upTo('1 minute'))", oldLine: null, newLine: 5 },
                { kind: 'context', text: '', oldLine: 5, newLine: 6 },
              ],
            },
          ],
        },
        {
          path: 'src/upload.ts',
          oldPath: null,
          status: 'added',
          additions: 12,
          deletions: 0,
          binary: false,
          hunkHash: 'f2',
          viewed: false,
          hunks: [],
        },
        ...[
          { path: 'src/queue/drain.ts', status: 'modified', additions: 6, deletions: 3 },
          { path: 'src/queue/limits.ts', status: 'modified', additions: 2, deletions: 2 },
          { path: 'test/upload.test.ts', status: 'added', additions: 41, deletions: 0 },
          { path: 'docs/old-notes.md', status: 'deleted', additions: 0, deletions: 18 },
        ].map((file, index) => ({ ...file, oldPath: null, binary: false, hunkHash: `f${index + 3}`, viewed: false, hunks: [] })),
      ],
      stats: { files: 6, additions: 63, deletions: 24, binary: 0 },
      repos: [],
      comments: [],
      truncated: false,
      note: null,
    },
  },
}

/** Go to file's ranking for whatever is typed: the scene answers one list, best match first. */
const mentions = {
  operation: 'fs.mentions',
  reply: { ok: true as const, output: { paths: ['src/upload.ts', 'test/upload.test.ts', 'src/upload-queue.ts'], total: 3, truncated: false } },
}

const readText = (path: string, body: string) => ({
  operation: 'fs.readText',
  reply: { ok: true as const, output: { path, text: body, bytes: body.length, modifiedAt: 1_796_489_400_000 } },
})

/** Download pressed: the short-lived link `fs.download` answers for the open file. */
const download = {
  operation: 'fs.download',
  reply: {
    ok: true as const,
    output: {
      url: '/plugins/tools-core/download/retry.ts?ticket=scene',
      name: 'retry.ts',
      path: '/home/pat/notrecode-threads/t1/retry.ts',
      bytes: text.length,
      expiresAt: 1_796_489_700_000,
    },
  },
}

const editors = {
  operation: 'machine.editors',
  reply: {
    ok: true as const,
    output: {
      preferred: 'zed',
      editors: [
        { id: 'vscode', label: 'VS Code' },
        { id: 'zed', label: 'Zed' },
        { id: 'file-manager', label: 'Finder' },
      ],
    },
  },
}

const opened = [editors, list(root), mentions, readText('retry.ts', text), threadDiff, download]

/** The workspace's README: headings, a list, a table, a fenced block and links, as a person's project writes one. */
const readme = [
  '# upload-retry',
  '',
  'Uploads files to the team bucket and retries a dropped connection with an exponential backoff, so a flaky network never loses a file. See [the design notes](docs/design.md) or the [Effect docs](https://effect.website).',
  '',
  '## Usage',
  '',
  '```ts',
  "import { uploadWithRetry } from './retry.ts'",
  '',
  "await Effect.runPromise(uploadWithRetry('report.pdf'))",
  '```',
  '',
  '## Options',
  '',
  '| Option | Default | What it does |',
  '| --- | --- | --- |',
  '| `base` | `500 millis` | The first wait after a dropped connection |',
  '| `cap` | `1 minute` | The longest wait between two tries |',
  '| `while` | `ConnectionDropped` | Which errors are retried |',
  '',
  '## Development',
  '',
  '1. `pnpm install`',
  '2. `pnpm test` runs the suite once; `pnpm run dev` watches.',
  '3. Open a pull request: **one change per revision**, with a test that fails before it.',
  '',
  '> The queue keeps the path and the workspace keeps the file, so a retry never reads a half-written copy.',
  '',
].join('\n')

const packageJson = `${JSON.stringify(
  {
    name: '@team/upload-retry',
    version: '1.4.0',
    description: 'Uploads with an exponential backoff on dropped connections',
    type: 'module',
    license: 'MIT',
    scripts: { dev: 'vitest', test: 'vitest run', build: 'tsc -b', lint: 'oxlint .', release: 'pnpm build && changeset publish' },
    dependencies: { effect: '4.1.7', '@effect/platform-node': '4.1.7' },
    devDependencies: { typescript: '7.0.2', vitest: '5.1.2', oxlint: '1.86.0', '@changesets/cli': '2.29.1' },
  },
  null,
  2,
)}\n`

export default defineScenes({
  plugin: 'tools-core',
  scenes: [
    {
      id: 'tools-core-files-empty',
      label: 'A workspace with no files yet',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [list({ path: '.', entries: [], total: 0, truncated: false })],
    },
    { id: 'tools-core-files-loading', label: 'Listing the workspace', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'tools-core-files-error',
      label: 'The listing was refused',
      state: 'error',
      viewport: 'desktop',
      fixtures: [{ operation: 'fs.list', reply: { ok: false, error: 'FsError: the workspace folder is gone: /home/pat/notrecode-threads/t1' } }],
    },
    {
      id: 'tools-core-files-populated',
      label: 'The workspace tree with retry.ts open at line 5',
      state: 'populated',
      viewport: 'desktop',
      fixtures: opened,
    },
    { id: 'tools-core-files-phone', label: 'The same file on a phone', state: 'phone', viewport: 'phone', fixtures: opened },
    {
      id: 'tools-core-files-markdown',
      label: 'README.md open, rendered',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [list(root), mentions, readText('README.md', readme), threadDiff],
    },
    {
      id: 'tools-core-files-markdown-phone',
      label: 'README.md rendered on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: [list(root), mentions, readText('README.md', readme), threadDiff],
    },
    {
      id: 'tools-core-files-package',
      label: 'package.json open: its scripts and dependencies',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [list(root), mentions, readText('package.json', packageJson), threadDiff],
    },
    {
      id: 'tools-core-files-package-phone',
      label: 'package.json on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: [list(root), mentions, readText('package.json', packageJson), threadDiff],
    },
  ],
})
