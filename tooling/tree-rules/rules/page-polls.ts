import { treeRule } from '../rule.ts'

/**
 * A page left in a hidden tab asks the server nothing (2026-12-23: every open tab went on reading its cards every 2 to
 * 30 s). A read on a timer is paced by `PageVisibility.poll`, or `rereads` for a view that already read at opening
 * (`@notrecode/web-plugin/visibility`): both stop while the tab is hidden and read at once when the person is back.
 */
const timer = /\bStream\.tick\(/u
const comment = /^\s*(\*|\/\/|\/\*)/u

/** The page modules that keep a plain timer, each with why. A file that drops its timer must leave the list. */
export const plainTimers = new Map(
  Object.entries({
    'apps/web/src/web/shell/shell-subscriptions.ts': 'a clock: it counts the seconds of a lost connection and reads nothing',
    'apps/web/src/web/views/sync-inspector.ts': 'a clock: it ages the rows it already has',
    'packages/web-plugin/src/visibility.ts': 'the paced timers themselves',
    'plugins/ai-accounts/src/ui/panel.ts': 'one tick that changes a word while an answer is awaited',
    'plugins/delegation/src/ui/row-subagents.ts': 'a clock: it ages the rows it already has',
    'plugins/host-monitor/src/ui/host.ts': 'the pace PageVisibility.followInUse gives it, which follows nothing in a hidden tab',
    'plugins/presence/src/ui/reading-marks.ts': 'a clock: it ages the marks it already has',
    'plugins/presence/src/ui/recently-left.ts': 'a clock: it ages the people it already has',
    'plugins/processes/src/ui/process-rows.ts': 'its clock, and a poll inside a LiveRead, which follows nothing in a hidden tab',
    'plugins/replay/src/web/replay-page.ts': 'the player: a frame per tick, from the recording it already has',
    'plugins/threads/src/ui/breadcrumb.ts': 'a clock: it counts the seconds of a running turn',
    'plugins/threads/src/ui/queue-outbox.ts': 'it tells the other tabs that this one still uploads, so it must go on while hidden, and reads nothing',
    'plugins/threads/src/ui/thread-line.ts': 'a clock: it folds the bands an answer emptied, and reads nothing',
    'plugins/threads/src/ui/thread-list.ts': 'a clock: it ages the rows it already has',
    'plugins/threads/src/ui/thread-view-part.ts': 'the player: a frame per tick, from the recording it already has',
    'plugins/timestamps/src/ui/stamp.ts': 'a clock: it ages the time it draws',
    'plugins/web-auth/src/web/login-page.ts': 'the person approves this browser from another tab or device, so it must go on while hidden',
  }),
)

/** The lines of a page module that start a plain timer. */
export const pagePolls = treeRule({
  id: 'page-polls',
  reads: path => /^(?:apps\/web\/src|packages\/web-plugin\/src|plugins\/[^/]+\/src\/(?:ui|web))\/.*\.ts$/u.test(path) && !path.endsWith('.gen.ts'),
  scan: ({ text }) => {
    const lines = text.split('\n').flatMap((line, index) => (timer.test(line) && !comment.test(line) ? [index + 1] : []))
    return lines.length === 0 ? undefined : lines
  },
})
