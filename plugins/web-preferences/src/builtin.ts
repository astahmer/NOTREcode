import { PanelBadge } from '@notrecode/runtime-contracts/ui'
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
        'How a thread shows its messages at a glance: the marks beside it, a Your messages button above the message box that lists what you wrote, or both. Left alone it is the marks, on a phone too. G then M opens the list in each. Every open page follows a change.',
    }),
  ),
  busyEnter: Schema.optionalKey(
    Schema.Literals(['queue', 'steer']).annotate({
      description:
        'What Enter does in a thread while a turn runs: queue the message for after the turn, or steer the turn at its next step. Alt+Enter does the other; Mod+Enter interrupts and sends now. Every open page follows a change.',
      default: 'queue',
    }),
  ),
  tintOwnMessages: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: 'Use a light wash of the theme accent behind your messages. Turn off to keep them grey.',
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
  draftNames: Schema.optionalKey(
    Schema.Union([
      Schema.Literal('auto').annotate({ title: 'Ask by itself' }),
      Schema.Literal('press').annotate({ title: 'Only when I press' }),
      Schema.Literal('off').annotate({ title: 'Off' }),
    ]).annotate({
      description:
        'Ask which file or recent thread you mean as you type, or only when you press Check names. Matching runs on this page without a model. Off loads no names. Enter sends your words as written unless you confirm a reference.',
      default: 'auto',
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
  tabWidth: Schema.optionalKey(
    Schema.Union([Schema.Literal('adaptive').annotate({ title: 'As needed' }), Schema.Literal('fixed').annotate({ title: 'One width' })]).annotate({
      title: 'Tab width',
      description:
        'How wide a tab is. As needed (the default): as wide as its title asks, up to the cap; when the row is full the widest give way first, down to a minimum, then it scrolls. One width: every tab of a strip the same, its long titles cut. Every open page follows a change.',
      default: 'adaptive',
    }),
  ),
  tabWidthCap: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 120, maximum: 480 })).annotate({
      title: 'Widest a tab grows',
      description:
        'The widest a tab grows while its title needs it, in pixels. 240 px draws five tabs across a 1280 px window; a longer title is cut there, and the whole one is in its tooltip. Every open page follows a change.',
      default: 240,
    }),
  ),
  tabProject: Schema.optionalKey(
    Schema.Union([
      Schema.Literal('off').annotate({ title: 'Off' }),
      Schema.Literal('icon').annotate({ title: 'Icon' }),
      Schema.Literal('short').annotate({ title: 'Short name' }),
      Schema.Literal('full').annotate({ title: 'Full name' }),
    ]).annotate({
      title: 'Project before a tab',
      description:
        "What a thread tab shows of its project before its title, only while the strip's tabs come from more than one project: nothing (the default), the project's own mark, its first two letters, or its folder name, cut where it meets the title. The whole name is in the tab's tooltip. Every open page follows a change.",
      default: 'off',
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
        "The places the phone's bottom bar holds, west to east: `new` (the quick actions), `search`, `more`, `inbox` (the notifications), or any panel kind id. Unset, it is today's bar: Threads, Inbox, New, Search and More. Fewer than two places left falls back to today's bar. `badges` names the kind whose count a place shows, or declares the count itself with the operation to read, the field of its answer and an optional tone (`{ operation, field, tone }`, with optional `input`, `watch` and `tone` one of accent, danger, success or attention), `icons` the icon each place draws instead of its own (`plus`, `grid`… from the page's icon set), `current` the extra panel kinds that keep a place marked current, and `hides` whether it hides under the keyboard only or folds to a handle on scrolling a thread too. Every open page follows a change.",
    }),
  ),
  floatingPhoneLook: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: 'A phone gets a floating bar, bottom sheets and calmer rows; Quota shows provider colors. Zen mode keeps its own bar.',
      default: false,
    }),
  ),
  searchOpensIn: Schema.optionalKey(
    Schema.Literals(['palette', 'screen']).annotate({
      description:
        'Where Search opens on a phone: the palette sheet (`palette`), or a full screen that merges the palette with the views by category (`screen`). Every open page follows a change.',
      default: 'palette',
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
        order: Schema.optionalKey(Schema.Array(Schema.String)),
        shown: Schema.optionalKey(Schema.Array(Schema.String)),
      }),
    ).annotate({
      description:
        "Per region of the page (`thread.header`, `thread.composer.meter`, `statusbar.items`…), the item ids to hide, the ids drawn first in that order, and the items offered hidden (a host reading) that you added, the core ones (`core:title`) and plugins' alike. The status bar's items popover and a drag between its items write it. Settings' Page regions shows one card per region with its items by name. Every open page follows a change.",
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
