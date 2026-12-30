import { defineScenes } from '@notrecode/ui-scenes/contracts'
import { settingsFrame } from './frame-fixture.ts'

/**
 * The Browser panel's scenes (`plugins/agent-browser/src/ui/browser-panel.ts`): a thread with no browser and the dev
 * servers it can open, the live view on its way, a browser that ended, and the page two people share, its picture and its
 * tabs, on a desktop and on a phone. `browser.view` answers as it does live: how the browser stands, then a picture.
 *
 * The thread a scene draws is the viewer's own (`apps/web/sandbox/islands.ts` passes it as the island's `threadId`). The
 * plugin's off state needs its typed refusal, which a scene's failure fixture cannot carry: `browser-panel.effect.test.ts`
 * proves it instead.
 */

const engines = {
  operation: 'browser.engines',
  reply: {
    ok: true as const,
    output: {
      default: 'chromium',
      engines: [
        { engine: 'chromium', label: 'Chromium', description: 'A fresh Chromium on the server, without your logins.', ready: true },
        { engine: 'cdp', label: 'Chrome over CDP', description: 'The browser at 127.0.0.1:9222, in a fresh profile.', ready: true },
      ],
    },
  },
}

const started = 1_766_000_000_000

const server = (name: string, thread: string | null, ports: Record<string, number>) => ({
  name,
  command: 'pnpm run dev',
  cwd: '/home/pat/notrecode',
  thread,
  env: {},
  ports,
  restart: { policy: 'never', maxRestarts: 3 },
  status: 'running',
  pid: 4242,
  exitCode: null,
  restarts: 0,
  startedAt: started,
  updatedAt: started,
  log: `/home/pat/.notrecode/processes/${name}.log`,
  note: null,
  terminal: false,
})

const servers = {
  operation: 'processes.list',
  reply: {
    ok: true as const,
    output: [server('web', 't1', { app: 5173 }), server('docs', null, { http: 4321 })],
  },
}

const place = {
  tabs: [
    { id: '1', url: 'http://localhost:5173/settings/profile', title: 'Settings · notrecode' },
    { id: '2', url: 'http://localhost:4321/guide', title: 'Guide' },
  ],
  active: '1',
  loading: false,
  width: 640,
  height: 400,
}

const suggestions = {
  operation: 'browser.suggestions',
  reply: {
    ok: true as const,
    output: {
      search: { name: 'Google', url: 'https://www.google.com/search?q=%s' },
      pages: [
        { url: 'http://localhost:5173/settings/profile', title: 'Settings · notrecode' },
        { url: 'http://localhost:4321/guide', title: 'Guide' },
      ],
    },
  },
}

const live = {
  operation: 'browser.view',
  reply: {
    ok: true as const,
    output: { _tag: 'State', open: true, held: false, engine: 'chromium', place },
    followedBy: [
      { _tag: 'Picture', codec: 'jpeg', key: true, data: settingsFrame, width: 640, height: 400, colours: 'jpeg', held: false, number: 1, sentAt: started },
    ],
  },
}

export default defineScenes({
  plugin: 'agent-browser',
  scenes: [
    {
      id: 'agent-browser-empty',
      label: 'No browser yet, and the dev servers it can open',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [{ operation: 'browser.view', reply: { ok: true, output: { _tag: 'State', open: false, held: false } } }, engines, servers, suggestions],
    },
    {
      id: 'agent-browser-loading',
      label: 'Looking for the thread’s browser',
      state: 'loading',
      viewport: 'desktop',
      fixtures: [engines, servers, suggestions],
    },
    {
      id: 'agent-browser-error',
      label: 'The browser ended on its own',
      state: 'error',
      viewport: 'desktop',
      fixtures: [
        {
          operation: 'browser.view',
          reply: { ok: true, output: { _tag: 'State', open: true, held: false, engine: 'chromium', place, problem: 'The browser of this thread stopped.' } },
        },
        engines,
        servers,
        suggestions,
      ],
    },
    {
      id: 'agent-browser-populated',
      label: 'The page the agent and the person share',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [live, engines, servers, suggestions],
    },
    { id: 'agent-browser-phone', label: 'The shared page, on a phone', state: 'phone', viewport: 'phone', fixtures: [live, engines, servers, suggestions] },
  ],
})
