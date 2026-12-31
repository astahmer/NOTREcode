import { Button } from '@effect/ui-kit'
import { buttonClasses } from './button-classes.ts'
import { type KitEntry, kitLayout } from './kit.ts'
import { panelClasses, panelIcons, PanelParts } from './panel.ts'

const rows = [
  { title: 'Fix the sign-in cookie path', meta: 'claude · 3 files', aside: 'now' },
  { title: 'Release notes for 0.4', meta: 'codex · waiting for review', aside: '3h' },
  { title: 'Aleksandra Wiśniewska-Kowalczyk’s very long thread title that wraps in the row instead of widening it', meta: 'opencode', aside: '2d' },
]

export const panelKit: KitEntry = {
  id: 'panel',
  title: 'Panel parts',
  group: 'Layout',
  source: "import { PanelParts, panelClasses, panelIcons } from '@notrecode/web-plugin/panel'",
  covers: ['@notrecode/web-plugin/panel'],
  description:
    'One look for every panel (DSH): a page inset, a header with a title, a count and the actions, a toolbar of search and segmented filters, rows or cards, and the four states — loading, empty, failed, unknown.',
  keywords: ['header', 'toolbar', 'filter', 'list', 'row', 'card', 'empty state', 'error state', 'skeleton', 'chips'],
  props: [
    { name: 'PanelParts.header', type: '(h, { title, count?, subtitle?, actions?, level? })', description: 'The header; count omitted while unknown.' },
    {
      name: 'PanelParts.segmented',
      type: '(h, { label, value, options, onPick, marker?, choice? })',
      description: 'A segmented filter or choice; see the segmented entry.',
    },
    { name: 'PanelParts.empty', type: '(h, { icon?, title, text?, action? })', description: 'Nothing to list, with the one action.' },
    { name: 'PanelParts.error', type: '(h, { message, recovery?, action? })', description: 'A failed read and how to recover.' },
    { name: 'PanelParts.failedRead', type: '(h, { title, reason, retry, tone? })', description: 'A read that failed: plain words, why, and Retry.' },
    { name: 'PanelParts.loading', type: '(h, { label, rows? })', description: 'Skeleton rows while reading.' },
    { name: 'PanelParts.unknown', type: '(h, { retry, label? })', description: 'Not read yet: never claims none.' },
  ],
  usage: "h.div.class(panelClasses.page).children(PanelParts.header(h, { title: 'Boards', count: boards.length }), …)",
  examples: [
    {
      id: 'header',
      label: 'Header with a count and one primary action',
      states: ['default'],
      code: "PanelParts.header(h, { title: 'Whiteboards', count: 3, subtitle: 'Boards you and your agents draw on', actions: [Button(h, { onPress }).class(buttonClasses.primarySm).children('New board')] })",
      render: (h, act) =>
        PanelParts.header(h, {
          title: 'Whiteboards',
          count: 3,
          level: 2,
          subtitle: 'Boards you and your agents draw on',
          actions: [
            Button(h, { props: { type: 'button' }, onPress: act('Pressed New board') })
              .class(buttonClasses.primarySm)
              .children('New board'),
          ],
        }),
    },
    {
      id: 'toolbar',
      label: 'Toolbar: search and a segmented filter',
      states: ['selected'],
      code: "h.div.class(panelClasses.toolbar).children(h.input.attr('type', 'search').class(panelClasses.search), PanelParts.segmented(h, { label: 'Status', value: 'open', options, onPick }))",
      render: (h, act) =>
        h.div.class(panelClasses.toolbar).children(
          h.input
            .attr('type', 'search')
            .attr('aria-label', 'Search')
            .attr('placeholder', 'Search')
            .class(panelClasses.search)
            .on('input', ({ value }) => act(`Typed ${value}`)),
          PanelParts.segmented(h, {
            label: 'Status',
            value: 'open',
            options: [
              { value: '', label: 'All' },
              { value: 'open', label: 'Open' },
              { value: 'done', label: 'Done' },
            ],
            onPick: value => act(`Picked ${value === '' ? 'All' : value}`),
          }),
        ),
    },
    {
      id: 'rows',
      label: 'Rows: title, meta, aside; a long title wraps',
      states: ['default', 'long'],
      code: "h.ul.class(panelClasses.list).children(h.li.class(panelClasses.row).children(h.div.class(panelClasses.rowMain).children(h.p.class(panelClasses.rowTitle).children(title), h.p.class(panelClasses.rowMeta).children(meta)), h.span.class(panelClasses.rowAside).children('3h')))",
      render: h =>
        h.ul.class(panelClasses.list).children(
          ...rows.map(row =>
            h.li
              .key(row.title)
              .class(panelClasses.row)
              .children(
                h.div
                  .class(panelClasses.rowMain)
                  .children(h.p.class(panelClasses.rowTitle).children(row.title), h.p.class(panelClasses.rowMeta).children(row.meta)),
                h.span.class(panelClasses.rowAside).children(row.aside),
              ),
          ),
        ),
    },
    {
      id: 'chips',
      label: 'Chips: one tone each',
      states: ['variant'],
      code: "h.div.class(panelClasses.chips).children(h.span.class(panelClasses.chipSuccess).children('Done'))",
      render: h =>
        h.div
          .class(panelClasses.chips)
          .children(
            h.span.class(panelClasses.chip).children('Off'),
            h.span.class(panelClasses.chipAccent).children('2 unread'),
            h.span.class(panelClasses.chipSuccess).children('Done'),
            h.span.class(panelClasses.chipWarning).children('Needs approval'),
            h.span.class(panelClasses.chipDanger).children('Failed'),
          ),
    },
    {
      id: 'empty',
      label: 'Empty: what is missing and the one action',
      states: ['empty'],
      code: "PanelParts.empty(h, { icon: panelIcons.inbox, title: 'No boards yet', text: 'A board keeps a drawing next to the thread.', action: { label: 'New board', onPress } })",
      render: (h, act) =>
        PanelParts.empty(h, {
          icon: panelIcons.inbox,
          title: 'No boards yet',
          text: 'A board keeps a drawing next to the thread.',
          action: { label: 'New board', onPress: act('Pressed New board') },
        }),
    },
    {
      id: 'error',
      label: 'Failed: what failed, how to recover, Retry',
      states: ['error'],
      code: "PanelParts.error(h, { message: 'The boards could not be read.', recovery: 'Run `notre doctor`, then retry.', action: { label: 'Retry', onPress } })",
      render: (h, act) =>
        PanelParts.error(h, {
          message: 'The boards could not be read.',
          recovery: 'Run `notre doctor`, then retry.',
          action: { label: 'Retry', onPress: act('Pressed Retry') },
        }),
    },
    {
      id: 'failed-read',
      label: 'Failed read: plain words first, why below, Retry beside',
      states: ['error'],
      code: "PanelParts.failedRead(h, { title: 'Couldn’t read the boards. Your drawings are kept.', reason: 'the server restarted', retry: Message.Retried() })",
      render: (h, act) =>
        PanelParts.failedRead(h, {
          title: 'Couldn’t read the boards. Your drawings are kept.',
          reason: 'the server restarted',
          retry: act('Pressed Retry'),
        }),
    },
    {
      id: 'loading',
      label: 'Loading: skeleton rows',
      states: ['loading'],
      code: "PanelParts.loading(h, { label: 'Reading boards' })",
      render: h => h.div.class(kitLayout.stack).children(PanelParts.loading(h, { label: 'Reading boards' })),
    },
    {
      id: 'unknown',
      label: 'Unknown: not read yet, never “none”',
      states: ['empty'],
      code: 'PanelParts.unknown(h, { retry: Message.Retried() })',
      render: (h, act) => PanelParts.unknown(h, { retry: act('Pressed Retry') }),
    },
  ],
}
