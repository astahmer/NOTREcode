import { Schema } from 'effect'

/** What a thread's browser accepts beyond its own switch: the adapter it drives and where a profile may live. */
const AgentBrowserConfig = Schema.Struct({
  adapter: Schema.optionalKey(Schema.Literal('playwright')).annotate({
    description: 'The browser engine the sidecar drives. One adapter today: playwright.',
  }),
  engine: Schema.optionalKey(Schema.NonEmptyString).annotate({
    description: 'The browser a thread opens in when nobody names one: `chromium`, or one another plugin adds (`notre browser engines` lists them).',
  }),
  idleMinutes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10_080 }))).annotate({
    description:
      'How many minutes a browser stays open while nobody uses, watches or holds it; its processes and memory are freed after that. Default 30; 0 keeps it until its thread is archived.',
  }),
  searchUrl: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^https?:\/\/[^\s%]+\S*%s\S*$/u))).annotate({
    description:
      'Where the address bar of the Browser panel looks up words that are no address, with `%s` in place of the words, such as `https://duckduckgo.com/?q=%s`. Google by default.',
  }),
  video: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      'Send the page to the Browser panel as video (AV1 or VP9) while somebody looks: sharp at 60 pictures a second on a tenth of the bandwidth. On by default; off, a page that moves comes as light JPEGs, which spares this machine processor time and about 200 MB of memory for each browser.',
    default: true,
  }),
  gpu: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      'Let a graphics card draw the pages of a browser that makes its own video: a large panel moves about twice as smoothly. On by default, and used on Linux when the account NOTREcode runs as may open the card (`sudo usermod -aG render <account>`, then restart the machine); without one the processor draws. Off, web pages never reach the graphics driver.',
    default: true,
  }),
  profileRoot: Schema.optionalKey(Schema.String).annotate({
    description: 'The folder the per-thread Chromium profiles are made in. System temp by default; a browser people sign in to is refused.',
  }),
})
type AgentBrowserConfig = typeof AgentBrowserConfig.Type

/**
 * The `agent-browser` built-in entry, as data (`browser.*`). Off by default: a browser is a process and machine time
 * this installation chooses to spend, and the isolation the plan owes (OS sandbox, egress and portal grants) is not
 * proven yet. `notre plugins enable agent-browser` enables it.
 */
export const agentBrowserBuiltin = {
  id: 'agent-browser',
  description:
    'A browser per thread: agents open a page, read it as roles, names and refs, click and fill it, and read its console, requests and screenshots, in a fresh Chromium profile this machine starts.',
  enabledByDefault: false,
  config: AgentBrowserConfig,
  personSettings: ['enabled'],
  manifest: {
    name: 'Browser',
    tags: ['agents'] as const,
    area: 'models' as const,
    requires: { plugins: ['threads'] },
    capabilities: { operations: ['browser.*'], permissions: ['process'] as const },
  },
  // Imported lazily: a boot with the entry off never evaluates the plugin, its driver or its sidecar.
  load: async (config: AgentBrowserConfig) => {
    const { browserPlugin } = await import('./plugin.ts')
    return [browserPlugin({ enabled: true, ...config })]
  },
}
