import { defineScenes } from '@notrecode/ui-scenes/contracts'

/**
 * The thread header's ▶ menu (`plugins/project-scripts/src/ui/scripts-menu.ts`): a project with no script draws nothing,
 * and the populated scene has the dev server running (its dot) beside Tests. A phone draws no ▶ menu (the palette's Run rows
 * and `notre scripts run` reach the same scripts there), so it has no scene: its empty page would repeat another plugin's.
 */

const scripts = {
  ok: true as const,
  output: {
    scripts: [
      { id: 'dev', name: 'Dev server', command: 'pnpm dev', previewUrl: 'localhost:5173', process: 'script:dev' },
      { id: 'test', name: 'Tests', command: 'pnpm test', process: 'script:test' },
      { id: 'storybook', name: 'Storybook', command: 'pnpm storybook', process: 'script:storybook' },
    ],
  },
}

const running = {
  ok: true as const,
  output: [
    {
      name: 'script:dev',
      command: 'pnpm dev',
      cwd: '/srv/app',
      thread: null,
      env: {},
      ports: {},
      restart: { policy: 'never', maxRestarts: 3 },
      status: 'running',
      pid: 4242,
      exitCode: null,
      restarts: 0,
      startedAt: 1,
      updatedAt: 1,
      log: '/srv/app/.notrecode/script-dev.log',
      note: null,
      terminal: false,
    },
  ],
}

export default defineScenes({
  plugin: 'project-scripts',
  scenes: [
    {
      id: 'project-scripts-empty',
      label: 'The project declares no script',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [{ operation: 'projectScripts.list', reply: { ok: true, output: { scripts: [] } } }],
    },
    { id: 'project-scripts-loading', label: 'Reading the scripts', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'project-scripts-error',
      label: 'The scripts could not be read',
      state: 'error',
      viewport: 'desktop',
      fixtures: [{ operation: 'projectScripts.list', reply: { ok: false, error: 'UnknownOperation: projectScripts.list is not served to this page' } }],
    },
    {
      id: 'project-scripts-populated',
      label: 'Run Dev server (running), Tests and Storybook',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [
        { operation: 'projectScripts.list', reply: scripts },
        { operation: 'processes.list', reply: running },
      ],
    },
  ],
})
