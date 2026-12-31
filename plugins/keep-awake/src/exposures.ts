import type { Exposure } from '@notrecode/runtime-contracts/exposure'

/**
 * What `keepAwake.status` and `keepAwake.release` offer each channel, as data: the plugin contributes it with
 * `whenLoaded`, so a generation without the mcp plugin skips it.
 */

/** One exposure entry: a tool every channel gets, with the CLI spelling and the human rendering. */
export type KeepAwakeExposureEntry = {
  readonly _tag: 'Tool'
  readonly operation: string
  readonly title: string
  readonly readOnly: boolean
  readonly cli: { readonly path: ReadonlyArray<string> }
  readonly render: { readonly _tag: 'Text'; readonly lines: ReadonlyArray<unknown> }
}

/**
 * `notre keep-awake status`: the inhibitor this machine holds and the work holding it. A status line when nothing holds
 * it, one row per holder otherwise, oldest first.
 */
export const keepAwakeExposureEntries = [
  {
    _tag: 'Tool',
    operation: 'keepAwake.status',
    title: 'Keep awake',
    readOnly: true,
    cli: { path: ['keep-awake'] },
    render: {
      _tag: 'Text',
      lines: [
        { status: '[[the sleep inhibitor is unavailable: {unavailable}]]' },
        // Each holder is a sentence, not a tab row: the label says what the work is, the operation and subject name it, and
        // the holder's own kind of work reads before a machine id. Nothing holding it is one line plus the command that
        // makes the machine stay awake when there is something to hold.
        {
          each: 'holders',
          lines: ['{label}: {operation}[[ {subject}]]', { status: '  holding since {since|time}' }],
          empty: 'nothing holds it: no run, fleet command or test run is in flight here',
        },
        {
          when: '{holders|count|map:0=1,*=}',
          lines: ['next: notre chat holds it for the length of a turn; notre keep-awake --json has the machine’s own state'],
        },
      ],
    },
  },
  /** `notre keep-awake release`: the machine may sleep now; the runs keep going, and work started after it holds again. */
  {
    _tag: 'Tool',
    operation: 'keepAwake.release',
    title: 'Let this machine sleep',
    readOnly: false,
    cli: { path: ['keep-awake', 'release'] },
    render: {
      _tag: 'Text',
      lines: [
        {
          when: '{holders|count|map:0=1,*=}',
          lines: ['released: this machine may sleep; the work in flight keeps going, and work that starts next holds it again'],
        },
        { each: 'holders', lines: ['still held by {label}: {operation}[[ {subject}]]'] },
      ],
    },
  },
  {
    _tag: 'Internal',
    operation: 'keepAwake.watch',
    reason: 'subscription: a live reader follows the status while the work holding it changes; keepAwake.status is the exposed read',
  },
] as const satisfies ReadonlyArray<KeepAwakeExposureEntry | Exposure>
