/**
 * What `starters.list` offers each channel, as data: the exposure entry the runtime built-in turns into a contribution
 * when the mcp built-in is active. It lives here, next to the operation it shows, so the plugin package never imports mcp
 * or docklayout (the runtime built-in already depends on both).
 */

/** One exposure entry: a tool every channel gets, with the CLI spelling and the human rendering, or a read no channel offers. */
type StartersExposureEntry = StartersTool | { readonly _tag: 'Internal'; readonly operation: string; readonly reason: string }

interface StartersTool {
  readonly _tag: 'Tool'
  readonly operation: string
  readonly title: string
  readonly readOnly: boolean
  readonly cli: { readonly path: ReadonlyArray<string> }
  readonly render: { readonly _tag: 'Text'; readonly lines: ReadonlyArray<unknown> }
}

/**
 * `notre starters`: the three tasks an empty thread offers, each with the prompt picking it writes. A projectless
 * installation says so instead of printing an empty list.
 */
export const startersExposureEntries = [
  {
    _tag: 'Tool',
    operation: 'starters.list',
    title: 'Starter tasks',
    readOnly: true,
    cli: { path: ['starters'] },
    render: {
      _tag: 'Text',
      lines: [
        // Which project the tasks are about comes first: the same installation prints other tasks in another project, and a
        // reader with no project needs to see that the list is empty for that reason.
        { when: '{project}', lines: ['project {project}'] },
        {
          each: 'tasks',
          lines: ['{title}', { status: '  {prompt}' }],
          empty: 'no starter tasks: this installation runs without a project',
        },
        { when: '{tasks|count|map:0=1,*=}', lines: ['next: run notre chat from a project directory; the project is the directory notre runs in'] },
        { when: '{unreadable|map:0=,*=short}', lines: ['{unreadable} file(s) of this project could not be read, so the list may be short'] },
      ],
    },
  },
] as const satisfies ReadonlyArray<StartersExposureEntry>

/** With `screens: phone` the owner's own page is the one reader: the read is classified, and no channel offers it. */
export const startersPageOnlyEntries = [
  {
    _tag: 'Internal',
    operation: 'starters.list',
    reason: 'owner page only: the setting `screens: everywhere` of the starters plugin offers it to agents, MCP and the command line',
  },
] as const satisfies ReadonlyArray<StartersExposureEntry>
