import { settingKindKey, settingSourceKey } from '@notrecode/runtime-contracts/settings'
import { Schema } from 'effect'
import { pageRegions } from './regions-page.ts'

/** A quick action's id: a built-in action, or a palette command (`page.*`). */
const QuickActionId = Schema.String.check(Schema.isPattern(/^(?:new-thread|search|inbox|threads|settings|page\.[a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*)*)$/u))

/** One action the phone's corner button holds: a built-in one, or a palette command by its id. */
const WebQuickAction = QuickActionId.annotate({ [settingKindKey]: 'command' })

/** The color scheme the web UI paints: the operating system's, or one picked. */
const webThemeModes = ['system', 'light', 'dark'] as const
const WebTheme = Schema.Struct({
  mode: Schema.Literals(webThemeModes).annotate({ description: 'Follow the system, or always light or dark.' }),
  name: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,47}$/u)).annotate({
    description:
      'A built-in theme, default (graphite), warm (stone and clay) or contrast (high contrast), or the id of a theme a plugin contributes (the themes plugin: neutral, dracula, koi-pond, night-reef…; Settings › Appearance lists them). A theme no plugin contributes paints the default colours.',
  }),
  motion: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "Let a theme's decoration move (Koi Pond's water, a scene's drift, Dracula's stars). On unless set to false: picking an animated theme is the choice; a system that asks for reduced motion keeps it still.",
    }),
  ),
  fps: Schema.optionalKey(
    Schema.Literals([15, 24, 30, 60]).annotate({
      title: 'Frame rate',
      description:
        'The most frames a second a moving decoration draws. Unset, each draws at the rate its theme declares (Koi Pond 60, a scene 30); a pick lowers it, never raises it. Lower saves battery.',
    }),
  ),
})

const WebConfig = Schema.Struct({
  theme: Schema.optionalKey(
    WebTheme.annotate({
      description: 'The web UI theme: light or dark (or follow the system) and a built-in theme. Every open page follows a change.',
      default: { mode: 'system', name: 'default' },
    }),
  ),
  fontSize: Schema.optionalKey(
    Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 13, maximum: 18 }))).annotate({
      description: "The text size in pixels of the thread's messages and the composer. Every open page follows a change.",
      default: 14,
    }),
  ),
  toolCalls: Schema.optionalKey(
    Schema.Literals(['folded', 'open']).annotate({
      description: 'How a finished turn\'s work draws in the thread: folded under one "Worked for" line, or open. Every open page follows a change.',
      default: 'folded',
    }),
  ),
  busyEnter: Schema.optionalKey(
    Schema.Literals(['queue', 'steer']).annotate({
      description:
        'What Enter does in a thread while a turn runs: queue the message for after the turn, or steer the turn at its next step. Alt+Enter does the other; Mod+Enter interrupts and sends now. Every open page follows a change.',
      default: 'queue',
    }),
  ),
  forceStopAfter: Schema.optionalKey(
    Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 1, maximum: 600 }))).annotate({
      description:
        'Seconds a turn may keep running after Stop before the composer offers Force stop, which takes the turn from its drive and cancels it now. Every open page follows a change.',
      default: 10,
    }),
  ),
  settingsOpensIn: Schema.optionalKey(
    Schema.Literals(['tab', 'overlay']).annotate({
      description: 'Where Settings opens: as a tab in the layout, or as a dialog over the page. Every open page follows a change.',
      default: 'tab',
    }),
  ),
  reloadOnUpdate: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        'Reload the page by itself once the server serves a newer build it cannot swap in place, at a quiet moment: no dialog or menu open and no key typed for a few seconds. A reload keeps drafts and the layout; when the focused field holds text a reload would drop, the page offers Reload instead. Off, the page always offers Reload. Every open page follows a change.',
      default: true,
    }),
  ),
  maxTabs: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 50 })).annotate({
      description:
        'The most tabs the main area keeps open. Beyond it the oldest closes: a preview tab first, then unpinned tabs, then pinned ones, least recently used first, never the tab just opened or one whose close prompt asks. Every open page follows a change.',
      default: 8,
    }),
  ),
  subagentsShown: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })).annotate({
      description:
        "How many of a thread's subagent threads the sidebar draws when its subagents open: running ones first, then the most recently active. Every open page follows a change.",
      default: 8,
    }),
  ),
  subagentsMore: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })).annotate({
      description: 'How many more subagent threads each Show more under an opened thread reads and draws. Every open page follows a change.',
      default: 20,
    }),
  ),
  quickActions: Schema.optionalKey(
    Schema.Array(WebQuickAction)
      .check(Schema.isMinLength(1), Schema.isMaxLength(4))
      .annotate({
        description:
          "The actions the phone's corner button holds, west to north on its arc: a built-in action, or any palette command by its id (`page.backlog.compose`, New backlog item). A tap runs the one picked last on this device; press and hold to pick another. With one action the button just runs it. Every open page follows a change.",
        default: ['new-thread', 'search', 'inbox', 'settings'],
      }),
  ),
  setupOpens: Schema.optionalKey(
    Schema.Literals(['first-visit', 'never']).annotate({
      description:
        'Whether the first visit to a brand-new installation (setup not complete, no thread yet) opens the setup page (`?setup`) by itself. Leaving that page, skipped or finished, sets it to never.',
      default: 'first-visit',
    }),
  ),
  regions: Schema.optionalKey(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        hidden: Schema.optionalKey(Schema.Array(Schema.String)),
        order: Schema.optionalKey(Schema.Array(Schema.String)),
        shown: Schema.optionalKey(Schema.Array(Schema.String)),
      }),
    ).annotate({
      description:
        "Per region of the page (`thread.header`, `thread.composer.meter`, `statusbar.items`…), the item ids to hide, the ids drawn first in that order, and the items offered hidden (a host reading) that you added, the core ones (`core:title`) and plugins' alike. The status bar's items menu and a drag between its items write it. Settings' Page regions shows one card per region with its items by name. Every open page follows a change.",
      default: {},
      // Every region the web page declares: its name, its slot, and the items that slot lists by name (`regions-page.ts`).
      'x-regions': pageRegions,
    }),
  ),
  panelNames: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(40))).annotate({
      description:
        "Your own name for a panel kind (`vcs-history`: `VCS`), shown in the rail, the tabs and the palette instead of the plugin's. Set from a rail item's or a tab's menu (Rename); remove a key to get the plugin's name back. Every open page follows a change.",
      default: {},
    }),
  ),
  documentWidth: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Int.check(Schema.isBetween({ minimum: 480, maximum: 6000 }))).annotate({
      description:
        "The width in pixels of each panel page, by panel kind (`inbox`, `settings-section`): drag a page's edge or nudge it with the arrows to widen it up to the panel's own width (the address bar keeps one panel's width), or double-click the edge to come back here. Unset, a page keeps its own default (1200 px, or 880 for a list), and a phone always fills its width. Every open page follows a change.",
      default: {},
    }),
  ),
  statusChips: Schema.optionalKey(
    Schema.Struct({
      order: Schema.Array(Schema.String),
      pinned: Schema.Array(Schema.String),
      hidden: Schema.Array(Schema.String),
      shortNames: Schema.Boolean,
      size: Schema.optionalKey(
        Schema.Struct({
          width: Schema.Number.check(Schema.isBetween({ minimum: 280, maximum: 960 })),
          height: Schema.Number.check(Schema.isBetween({ minimum: 240, maximum: 1600 })),
        }),
      ),
    }).annotate({
      description:
        "The status bar's chips (an AI account's id for the account chips): their order, the pinned ones drawn first, the hidden ones, whether a chip shows its short name, and the size the account cards were dragged to. Set from a chip's menu and the cards' corner grip; every open page follows at once.",
      default: { order: [], pinned: [], hidden: [], shortNames: true },
      // The chips the status bar has are the AI accounts: Settings lists them to drag into order, pin and hide.
      [settingSourceKey]: { operation: 'accounts.list', id: 'account.id', label: 'account.displayName', order: 'order', flags: ['pinned', 'hidden'] },
    }),
  ),
})

/**
 * Preferences of the web UI that belong to the installation rather than to one browser: the theme, and whether a finished
 * turn's work starts folded. It contributes no
 * operation; the page reads `web.*` through `config.get` and follows `config.changes`, so the CLI, an agent or another
 * page changing it repaints every open page.
 */
export const webBuiltin = {
  id: 'web',
  description: "Web UI preferences shared by every browser of the installation (theme, folded tool calls, which region items show, the status bar's chips).",
  enabledByDefault: true,
  manifest: { tags: ['ui'] as const, area: 'general' as const, hosts: ['web'] as const },
  config: WebConfig,
  machineSettings: ['theme', 'regions', 'statusChips'],
  load: async () => [],
}
