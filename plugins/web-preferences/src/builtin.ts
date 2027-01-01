import { densityNames } from '@notrecode/design/tokens'
import { builtinKeymapPresets, KeymapActive, KeymapBinding, KeymapPreset, keymapPresets } from '@notrecode/runtime-contracts/keymap'
import { LayoutPreset } from '@notrecode/runtime-contracts/layout'
import { PanelBadge } from '@notrecode/runtime-contracts/ui'
import { settingKindKey, settingSourceKey } from '@notrecode/runtime-contracts/settings'
import { SearchPin } from '@notrecode/runtime-contracts/search-pin'
import { SettingsNav } from '@notrecode/runtime-contracts/settings-category'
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
  replyPlaceholder: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(120)).annotate({
      description:
        'What an open thread\'s empty message box says before you type, such as a distribution\'s own follow-up line. Unset, it reads "Reply   @ mention · / commands". A side chat and a busy turn keep their own lines. Every open page follows a change.',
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
  contextPlacement: Schema.optionalKey(
    Schema.Literals(['column', 'card']).annotate({
      description:
        "Where an open thread's details show: `column` docks them beside the thread, `card` floats them as a card over the thread's top right, which takes no width from it. The thread details toggle opens and closes either. Every open page follows a change.",
      default: 'column',
    }),
  ),
  replyMeta: Schema.optionalKey(
    Schema.Literals(['shown', 'hidden']).annotate({
      description:
        'The quiet lines under a finished reply: where and with which model it was answered, and what its tools did and how long they took. `hidden` leaves the reply alone, and on a wide screen the Copy under the newest reply shows on hover like the others. Every open page follows a change.',
      default: 'shown',
    }),
  ),
  answerActions: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isPattern(/^(copy|more|time|[a-z][a-z0-9-]*\/[A-Za-z0-9._-]+)$/u)))
      .check(Schema.isMaxLength(12))
      .annotate({
        description:
          "The icons under an answer, in order: `copy`, `time`, `more` (the ⋯ holding every other action), or a plugin's message action by `<plugin>/<id>` (`threads/fork` Fork from here, `annotations/reply` Reply, `backlog/add-message` Add to backlog). An action whose plugin is off is left out, with no gap. Empty keeps Copy, the ⋯ and the time. Every open page follows a change.",
        default: [],
      }),
  ),
  workSummary: Schema.optionalKey(
    Schema.Literals(['counts', 'actions']).annotate({
      description:
        "How a folded turn's work is summed up: `counts` says how long it worked and how many tool calls ran (Worked for 1.1s · 1 tool call), `actions` says how long it worked, then what it did in words (Read 1 file and ran 1 command). Every open page follows a change.",
      default: 'counts',
    }),
  ),
  composerStart: Schema.optionalKey(
    Schema.Literals(['plus', 'clip']).annotate({
      description:
        'How the button at the start of the message box looks: `plus` is a round plus, `clip` a bare paperclip. Either opens the same menu of commands, skills and files. Every open page follows a change.',
      default: 'plus',
    }),
  ),
  settingsFrame: Schema.optionalKey(
    Schema.Literals(['dialog', 'wide']).annotate({
      description:
        'How Settings looks when it opens over the page: `dialog` is a centred dialog with the All, NOTREcode and Plugins switch over its sections, `wide` fills the window but a 40 px margin and shows its section list alone. Every open page follows a change.',
      default: 'dialog',
    }),
  ),
  settingsChrome: Schema.optionalKey(
    Schema.Literals(['full', 'crumb']).annotate({
      description:
        'What Settings draws around a section: `full` is a title bar, the section\'s big heading with where it comes from, a search and Modified beside it, and Saving to; `crumb` is one line naming Settings and the section with Restore defaults and close, the search a quiet row in the section list, the popup on the ground of the page, and on a phone an icon list beside the section. Every open page follows a change.',
      default: 'full',
    }),
  ),
  timeDividers: Schema.optionalKey(
    Schema.Literals(['shown', 'hidden']).annotate({
      description:
        'The lines naming the day and time between a thread\'s messages ("Today 21:40"). `hidden` leaves the messages alone; where you stopped reading still shows. Every open page follows a change.',
      default: 'shown',
    }),
  ),
  composerFocus: Schema.optionalKey(
    Schema.Literals(['ring', 'quiet']).annotate({
      description:
        'How the message box shows it has the focus: `ring` draws the focus ring around it, `quiet` draws neither ring nor a lighter border, only the caret. Every open page follows a change.',
      default: 'ring',
    }),
  ),
  composerPadding: Schema.optionalKey(
    Schema.Literals(['snug', 'roomy']).annotate({
      description:
        'How much room the message box keeps around its words and buttons: `snug` is the compact box; `roomy` starts the words 16 px in on two lines and keeps 8 px around the buttons under them. Every open page follows a change.',
      default: 'snug',
    }),
  ),
  phoneComposer: Schema.optionalKey(
    Schema.Literals(['stacked', 'inline', 'collapsed']).annotate({
      description:
        'How a phone lays out the message box of an open thread: `stacked` keeps the words over their row of buttons; `inline` draws one line of words with send beside it, and the paperclip and model chip under them; `collapsed` rests as one short line with send beside it and the model chip under it, and opens into the stacked box when tapped, while it holds files or a second line. Every open page follows a change.',
      default: 'stacked',
    }),
  ),
  sidebarLines: Schema.optionalKey(
    Schema.Literals(['foot',  'edge']).annotate({
      description:
        'Where the left sidebar draws its line: `foot` over the sidebar\'s foot of controls, its edge the sidebar\'s own fill; `edge` a line between the sidebar and the page and none over the foot. Every open page follows a change.',
      default: 'foot',
    }),
  ),
  projectBadge: Schema.optionalKey(
    Schema.Literals(['initials',  'folder']).annotate({
      description:
        'What stands for a project that has no picture: `initials` its first two letters on a tint its name picks; `folder` a plain folder glyph. A project with a picture shows its picture either way. Every open page follows a change.',
      default: 'initials',
    }),
  ),
  pathLinks: Schema.optionalKey(
    Schema.Literals(['code',  'plain']).annotate({
      description:
        'How a reply draws a file it names: `code` as an inline code chip; `plain` as coloured text after a small file icon. Either opens the file. Every open page follows a change.',
      default: 'code',
    }),
  ),
  startRow: Schema.optionalKey(
    Schema.Literals(['packed', 'spread']).annotate({
      description:
        'The new-thread page\'s row under the message box: `packed` keeps the folder, where the thread works and its machine together at the start; `spread` keeps the folder at the start and puts the other two at the end. Every open page follows a change.',
      default: 'packed',
    }),
  ),
  startWorks: Schema.optionalKey(
    Schema.Literals(['words', 'branch']).annotate({
      description:
        'Where a new thread works, on the row under the message box: `words` says "In the folder" among the chips at the end; `branch` names the checkout\'s branch with a branch icon next to the folder at the start. Every open page follows a change.',
      default: 'words',
    }),
  ),
  modelNames: Schema.optionalKey(
    Schema.Literals(['full', 'short']).annotate({
      description:
        'How the message box\'s model chip names the model: `full` keeps its whole id (`anthropic/claude-sonnet`), `short` drops the provider path and keeps the words that tell two models apart. The picker and the chip\'s tip still name the whole id. Every open page follows a change.',
      default: 'full',
    }),
  ),
  topBars: Schema.optionalKey(
    Schema.Literals(['ruled', 'open']).annotate({
      description:
        'The bars at the top of the sidebar and the thread: `ruled` keeps them 36 to 44 px tall with a line under the sidebar\'s, `open` makes both 52 px tall with no line, the title row of a desktop app. Every open page follows a change.',
      default: 'ruled',
    }),
  ),
  threadStart: Schema.optionalKey(
    Schema.Literals(['bottom', 'top']).annotate({
      description:
        'Where a thread shorter than the page sits: `bottom` keeps it at the foot, next to the message box, as a chat does; `top` starts it under the header, as a document does. A long thread fills the page either way. Every open page follows a change.',
      default: 'bottom',
    }),
  ),
  workRow: Schema.optionalKey(
    Schema.Literals(['plain', 'ruled']).annotate({
      description:
        'A finished turn\'s "Worked for" row: `plain` is the line alone; `ruled` spans the column, adds the time the turn ended at its end and a line under it, and drops Expand all. Every open page follows a change.',
      default: 'plain',
    }),
  ),
  settingsRows: Schema.optionalKey(
    Schema.Literals(['sourced', 'bare']).annotate({
      description:
        'What a setting\'s row in Settings shows beside its control: `sourced` adds where its value comes from ("Set in … · default") and its Reset; `bare` keeps the name, its sentence and the control. Every open page follows a change.',
      default: 'sourced',
    }),
  ),
  settingsControls: Schema.optionalKey(
    Schema.Literals(['buttons', 'switches']).annotate({
      description:
        'How Settings draws a choice: `buttons` shows every value as a row of buttons; `switches` draws an on/off choice as a switch and a longer list as a select. Every open page follows a change.',
      default: 'buttons',
    }),
  ),
  startHeading: Schema.optionalKey(
    Schema.Literals(['bold', 'regular']).annotate({
      description:
        'The new-thread page\'s question over the message box: `bold` sets it in semibold; `regular` in the regular weight with the project\'s name alone in bold. On a phone `regular` also centres the question and the message box; on a desktop it draws the row under the box in small muted words. Every open page follows a change.',
      default: 'bold',
    }),
  ),
  terminalChrome: Schema.optionalKey(
    Schema.Literals(['tabs', 'floating']).annotate({
      description:
        'What the terminal draws around its screen: `tabs` gives it a tab row with its buttons; `floating` keeps the screen alone with a small cluster of split, new, close and hide buttons over its top right corner. Every open page follows a change.',
      default: 'tabs',
    }),
  ),
  settingsNav: Schema.optionalKey(
    SettingsNav.annotate({
      description:
        'Settings\' section list arranged by hand: headings in order, each naming its sections by id (`general`, `plugin:<id>`), each under another label when given. The heading marked `rest` gathers every section the others leave out; with none, they follow under Plugins. Empty: the built-in headings. Every open page follows a change.',
      default: [],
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
  floatingPhoneLook: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: 'A phone gets a floating bar, bottom sheets and calmer rows; Quota shows provider colors. Zen mode keeps its own bar.',
      default: false,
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
  keymapActive: Schema.optionalKey(
    KeymapActive.annotate({
      description:
        'The active keymap preset per surface: `web` (and later `tui`) names a preset from the built-in `t3code` keymap or `web.keymapPresets`. Unset, the shell keeps its own keys plus `web.keymapBindings`; an id no preset names also keeps them.',
    }),
  ),
  keymapBindings: Schema.optionalKey(
    Schema.Array(KeymapBinding).annotate({
      description:
        'Your own key bindings, applied on top of the active preset (Settings › Keybindings writes them): each { key, command, when?, surface, input? }. An entry replaces the preset bindings of the same command and input and answers its chord before the preset’s other commands; an empty key leaves that action without one.',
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
    'replyPlaceholder',
    'tintOwnMessages',
    'afterSend',
    'forceStopAfter',
    'settingsOpensIn',
    'contextPlacement',
    'replyMeta',
    'answerActions',
    'workSummary',
    'composerStart',
    'settingsFrame',
    'settingsChrome',
    'timeDividers',
    'composerFocus',
    'composerPadding',
    'phoneComposer',
    'sidebarLines',
    'projectBadge',
    'pathLinks',
    'startRow',
    'startWorks',
    'modelNames',
    'topBars',
    'threadStart',
    'workRow',
    'settingsRows',
    'settingsControls',
    'startHeading',
    'terminalChrome',
    'settingsNav',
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
    'searchOpensIn',
    'quickActions',
    'searchPins',
    'setupOpens',
    'regions',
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
