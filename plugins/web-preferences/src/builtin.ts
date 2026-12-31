import { densityNames } from '@notrecode/design/tokens'
import { builtinKeymapPresets, KeymapActive, KeymapBinding, KeymapPreset, keymapPresets } from '@notrecode/runtime-contracts/keymap'
import { LayoutPreset } from '@notrecode/runtime-contracts/layout'
import { PanelBadge } from '@notrecode/runtime-contracts/ui'
import { PagePart } from '@notrecode/runtime-contracts/page-parts'
import { settingKindKey, settingSourceKey } from '@notrecode/runtime-contracts/settings'
import { SearchPin } from '@notrecode/runtime-contracts/search-pin'
import { Schema } from 'effect'
import { pageRegions } from './regions-page.ts'

/** A quick action's id: a built-in action, or a palette command (`page.*`). */
const QuickActionId = Schema.String.check(Schema.isPattern(/^(?:new-thread|search|inbox|threads|settings|page\.[a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*)*)$/u))

/** One action the phone's corner button holds: a built-in one, or a palette command by its id. */
const WebQuickAction = QuickActionId.annotate({ [settingKindKey]: 'command' })

/** One place of the phone's bottom bar: a built-in place, `inbox`, or any panel kind id. */
const PhonePlace = Schema.String.check(Schema.isMinLength(1))

/** A bar badge's tone: a panel badge's three, plus full red `attention` for a count that needs you. */
const PhoneBadgeTone = Schema.Literals(['accent', 'danger', 'success', 'attention'])

/** A count the bar declares itself: a panel kind's badge, with an optional bar-only tone. */
const PhoneBarBadge = Schema.Struct({ ...PanelBadge.fields, tone: Schema.optionalKey(PhoneBadgeTone) })

/** The phone's bottom bar: the places it holds west to east, and the counts, icons and current marks they follow. */
const PhoneBar = Schema.Struct({
  places: Schema.Array(PhonePlace).check(Schema.isMinLength(2), Schema.isMaxLength(5)),
  /** Place → the kind whose declared badge it shows (Threads can show the inbox's waiting count), or a badge it declares itself. */
  badges: Schema.optionalKey(Schema.Record(PhonePlace, Schema.Union([Schema.String, PhoneBarBadge]))),
  /** Place → the icon it draws (`plus`, `grid`… from the page's icon set); absent keeps the place's own icon. */
  icons: Schema.optionalKey(Schema.Record(PhonePlace, Schema.String)),
  /** Place → extra panel kinds that keep it marked as the current place (a thread keeps Threads current). */
  current: Schema.optionalKey(Schema.Record(PhonePlace, Schema.Array(Schema.String))),
  /** What hides the bar: under the keyboard (the default), or on scrolling a thread too. */
  hides: Schema.optionalKey(Schema.Literals(['keyboard', 'scroll'])),
})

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
  recentThreads: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
      description:
        'How many previously opened threads each panel keeps ready to show immediately. Set to 0 to reload every time. Drafts and attached files stay.',
      default: 8,
    }),
  ),
  threadMarks: Schema.optionalKey(
    Schema.Literals(['rail', 'list', 'both']).annotate({
      description:
        'How a thread shows its messages at a glance: the marks beside it, a Your messages button above the composer that lists what you wrote, or both. A wide page defaults to the marks. A phone always uses the list. G then M opens the list in each. Every open page follows a change.',
    }),
  ),
  threadMarksPlace: Schema.optionalKey(
    Schema.Literals(['in-the-row', 'left-of-the-box', 'above-the-box']).annotate({
      description:
        "Where Your messages appears when shown: in the composer's row after its last item (the icon and how many messages it lists), in the free margin left of the composer level with it, or in the row above the composer. Where that margin is too narrow (a small pane, a side chat) the button goes in the composer's own row. On phones it goes in More unless placed above the box.",
      default: 'in-the-row',
    }),
  ),
  busyEnter: Schema.optionalKey(
    Schema.Literals(['queue', 'steer']).annotate({
      description:
        'What Enter does in a thread while a turn runs: queue the message for after the turn, or steer the turn at its next step. Alt+Enter does the other; Mod+Enter stops the turn and sends now. Every open page follows a change.',
      default: 'queue',
    }),
  ),
  composerPlaceholder: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(120)).annotate({
      description:
        'What a new thread\'s empty message box says before you type, such as a distribution\'s own invitation. Unset, it reads "Ask anything   @ mention · / commands". A reply box and a busy turn keep their own lines. Every open page follows a change.',
    }),
  ),
  tintOwnMessages: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: 'Use a light wash of the theme accent behind your messages. Disable it to keep them grey.',
      default: true,
    }),
  ),
  afterSend: Schema.optionalKey(
    Schema.Union([Schema.Literal('stay').annotate({ title: 'Stay where I am' }), Schema.Literal('go').annotate({ title: 'Go to my message' })]).annotate({
      description:
        'What a thread does when you send or steer while you read further up: stay on the line you read, or go to your message. At the newest message it follows the answer either way. Every open page follows a change.',
      default: 'go',
    }),
  ),
  forceStopAfter: Schema.optionalKey(
    Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 1, maximum: 600 }))).annotate({
      description:
        'Seconds a turn may keep running after Stop before the composer offers Force stop, which takes the turn from its drive and stops it now. Every open page follows a change.',
      default: 10,
    }),
  ),
  settingsOpensIn: Schema.optionalKey(
    Schema.Literals(['tab', 'overlay']).annotate({
      description: 'Where Settings opens: as a tab in the layout, or as a dialog over the page. Every open page follows a change.',
      default: 'tab',
    }),
  ),
  pageFreezeRecorder: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        'Save diagnostic details in this browser and on this installation’s server when a visible page stops responding. Turning this off stops the recorder on every open page.',
      default: true,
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
  phoneBar: Schema.optionalKey(
    PhoneBar.annotate({
      description:
        "The places the phone's bottom bar holds, west to east: `new` (the quick actions), `search`, `more`, `inbox` (the Inbox), or any panel kind id. Unset, it is today's bar: Threads, Inbox, New, Search and More. Fewer than two places left falls back to today's bar. `badges` names the kind whose count a place shows, or declares the count itself with the operation to read, the field of its answer and an optional tone (`{ operation, field, tone }`, with optional `input`, `watch` and `tone` one of accent, danger, success or attention), `icons` the icon each place draws instead of its own (`plus`, `grid`… from the page's icon set), `current` the extra panel kinds that keep a place marked current, and `hides` whether it hides under the keyboard only or folds to a handle on scrolling a thread too. Every open page follows a change.",
    }),
  ),
  newestAtBottom: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: 'On phones, show the newest rows at the bottom of Threads, Inbox and Pull requests. Disable it to show them at the top.',
      default: true,
    }),
  ),
  density: Schema.optionalKey(
    Schema.Literals(densityNames).annotate({
      description:
        'How tight the controls are: `compact` draws every button, field and row control smaller (32 px desk controls become 28, the 44 px phone and touch targets 36). Every open page follows a change.',
      default: 'comfortable',
    }),
  ),
  clockStyle: Schema.optionalKey(
    Schema.Literals(['none', 'leading-zero']).annotate({
      description:
        'How clock times read in an open thread: message times, tool and turn-rail stamps and day dividers. `none` writes the hour without a leading zero (9:05, 21:40), `leading-zero` with one (09:05, 21:40). Clock, time, hour, leading zero, 24 hour. An open thread follows a change; the thread list and other pages read it the next time they draw.',
      default: 'none',
    }),
  ),
  contextColumnStartsFolded: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        'Start the context column beside a thread folded to its toggle on a device where you have not opened or folded it yet. Your own open or fold on a device always wins. Every open page follows a change.',
      default: false,
    }),
  ),
  floatingPhoneLook: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: 'A phone gets a floating bar, bottom sheets and calmer rows; Quota shows provider colors. Zen mode keeps its own bar.',
      default: false,
    }),
  ),
  hiddenParts: Schema.optionalKey(
    Schema.Array(PagePart).annotate({
      description:
        'The fixed parts of the page to leave out, for a calmer page with one thread list and one thread\'s messages: `activity-rail` (the column of views left of the sidebar), `history-buttons`, `sidebar-header` (the sidebar view\'s name, grip and menu), `thread-list-tools` (the icons and filter chips above the thread list), `thread-row-marks` (a row\'s state, creator, project and model marks), `tabs`, `thread-launchers` (Side chat, Changes, Files, VCS in the thread header), `route-chip` (the model in the thread header), `share`, `turn-rail`, `column-handle`, `context-column`, `date-dividers`, `answer-receipts` (`Answered on…` under a reply), `approval-receipts` (`Approved by…` where a decided call\'s buttons were), `composer-extras` (the agent and status buttons, auto-retry and the run meter under the composer) and `status-bar`. The command palette still opens every view a hidden part led to. Every open page follows a change.',
      default: [],
    }),
  ),
  searchOpensIn: Schema.optionalKey(
    Schema.Literals(['palette', 'screen']).annotate({
      description:
        'Where Search opens on a phone: a full-page search with every entry as a tile by category (`screen`), or the plain list in a sheet (`palette`). A wide page always shows the list. Every open page follows a change.',
      default: 'screen',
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
  searchPins: Schema.optionalKey(
    Schema.Array(SearchPin).annotate({
      description:
        'The results pinned to the top of Search, in order: any command, operation, thread or item its pin button added. A pinned command whose plugin is off is left out until the plugin is on again. Every open page follows a change.',
      default: [],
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
        destinations: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
        views: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
        labels: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
        order: Schema.optionalKey(Schema.Array(Schema.String)),
        shown: Schema.optionalKey(Schema.Array(Schema.String)),
      }),
    ).annotate({
      description:
        "Per region of the page (`thread.header`, `thread.composer.meter`, `statusbar.items`…), the item ids to hide, the ids drawn first in that order, and the items offered hidden (hidden by default) that you added, the core ones (`core:title`) and plugins' alike. The status bar's items popover and a drag between its items write it. Settings' Page regions shows one card per region with its items by name. Every open page follows a change.",
      default: {},
      // Every region the web page declares: its name, its slot, and the items that slot lists by name (`regions-page.ts`).
      'x-regions': pageRegions,
    }),
  ),
  railKinds: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMinLength(1))).annotate({
      description:
        "The panel kinds a device's left rail is offered beside Threads, top to bottom (`plugins`, `triggers`, `skills`…; page.state lists the kinds), for a distribution that draws its own rail. Unset, every plugin view that asks for a place joins it. Each is offered once per device, so one the person closes stays closed; a kind no enabled plugin registers is skipped.",
    }),
  ),
  railPlace: Schema.optionalKey(
    Schema.Literals(['column', 'sidebar']).annotate({
      description:
        "Where the left rail's views draw while the sidebar is open: `column`, the labelled icons in their own column beside the thread list, or `sidebar`, one row each (icon and name) across the top of the list with the foot's icons under it, as one sidebar of rows. A folded sidebar keeps the column. Every open page follows a change.",
      default: 'column',
    }),
  ),
  panelNames: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(40))).annotate({
      description:
        "Your own name for a panel kind (`vcs-history`: `VCS`), shown in the rail, the tabs and the palette instead of the plugin's. Set from a rail item's or a tab's menu (Rename); remove a key to get the plugin's name back. Every open page follows a change.",
      default: {},
    }),
  ),
  layoutPresets: Schema.optionalKey(
    Schema.Array(LayoutPreset).annotate({
      description:
        'Named panel layouts as data, each an id, a name and a docklayout document. Any pack or person declares its own here and selects one with `web.layoutPreset`. The built-in `t3code` layout preset is always available first; unset, no other named layout exists and today’s layout stays the default.',
    }),
  ),
  layoutPreset: Schema.optionalKey(Schema.NonEmptyString).annotate({
    description:
      'The id of the layout preset a browser profile with no saved layout starts on, and the one Restore default layout returns to: `t3code` opens the default layout of the reference harness, or an id from `web.layoutPresets`. Unset, or an id no preset names, keeps today’s layout (the thread list in a 320 px left sidebar and the new-thread page in the middle). A saved layout on a device always wins until it is reset.',
  }),
  keymapPresets: Schema.optionalKey(
    Schema.Array(KeymapPreset).annotate({
      description:
        'Named keymaps as data, each { id, name, bindings: [{ key, command, when?, surface }] }: `key` is a chord such as `mod+b`, `command` a typed page command or operation id, `when` an optional context expression (`composerFocus && !terminalFocus`) and `surface` web, tui or any. Any pack or person declares its own preset here and selects one with `web.keymapActive`. The built-in `t3code` keymap preset is always available first.',
    }),
  ),
  keymapActive: Schema.optionalKey(KeymapActive.annotate({
    description:
      'The active keymap preset per surface: `web` (and later `tui`) names a preset from the built-in `t3code` keymap or `web.keymapPresets`. Unset, the shell keeps its own keys plus `web.keymapBindings`; an id no preset names also keeps them.',
  })),
  keymapBindings: Schema.optionalKey(
    Schema.Array(KeymapBinding).annotate({
      description:
        'Your own key bindings, applied on top of the active preset: each { key, command, when?, surface, input? }. An entry replaces the preset binding of the same command and answers its chord before the preset’s other commands.',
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
      sort: Schema.optionalKey(Schema.Literals(['most-left', 'mine'])),
      size: Schema.optionalKey(
        Schema.Struct({
          width: Schema.Number.check(Schema.isBetween({ minimum: 280, maximum: 960 })),
          height: Schema.Number.check(Schema.isBetween({ minimum: 240, maximum: 1600 })),
        }),
      ),
    }).annotate({
      description:
        "The status bar's chips (an AI account's id for the account chips): their order, the pinned ones drawn first, the hidden ones, whether a chip shows its short name, and the size the account cards were dragged to. Set from a chip's menu and the cards' corner grip; every open page follows at once. `sort`: `most-left` (default) puts the accounts with the most quota left first, `mine` keeps the order you arranged.",
      default: { order: [], pinned: [], hidden: [], shortNames: true },
      // The chips the status bar has are the AI accounts: Settings lists them to drag into order, pin and hide.
      [settingSourceKey]: { operation: 'accounts.list', id: 'account.id', label: 'account.displayName', order: 'order', flags: ['pinned', 'hidden'] },
    }),
  ),
})

/**
 * Settings of the web UI that belong to the installation rather than to one browser: the theme, and whether a finished
 * turn's work starts folded. It contributes no
 * operation; the page reads `web.*` through `config.get` and follows `config.changes`, so the CLI, an agent or another
 * page changing it repaints every open page.
 */
export const webBuiltin = {
  id: 'web',
  description: "Web UI settings shared by every browser of the installation (theme, folded tool calls, which region items show, the status bar's chips).",
  enabledByDefault: true,
  manifest: { tags: ['ui'] as const, area: 'general' as const, hosts: ['web'] as const },
  config: WebConfig,
  machineSettings: ['theme', 'regions', 'statusChips'],
  // Every one of these is a value the page draws: the page reads them with one `config.values`, not one `config.get`.
  pageSettings: [
    'theme',
    'fontSize',
    'toolCalls',
    'recentThreads',
    'threadMarks',
    'threadMarksPlace',
    'busyEnter',
    'composerPlaceholder',
    'tintOwnMessages',
    'afterSend',
    'forceStopAfter',
    'settingsOpensIn',
    'pageFreezeRecorder',
    'reloadOnUpdate',
    'maxTabs',
    'subagentsShown',
    'subagentsMore',
    'phoneBar',
    'newestAtBottom',
    'density',
    'clockStyle',
    'floatingPhoneLook',
    'hiddenParts',
    'contextColumnStartsFolded',
    'searchOpensIn',
    'quickActions',
    'searchPins',
    'setupOpens',
    'regions',
    'railKinds',
    'railPlace',
    'panelNames',
    'documentWidth',
    'statusChips',
    'layoutPresets',
    'layoutPreset',
    'keymapPresets',
    'keymapActive',
    'keymapBindings',
  ],
  offers: async () => builtinKeymapPresets.map(keymapPresets.offer),
  load: async () => [],
}
