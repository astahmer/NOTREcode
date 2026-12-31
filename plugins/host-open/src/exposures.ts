/**
 * What `machine.editors`, `machine.open` and `machine.where` offer each channel, as data: the exposure entries the runtime built-in turns into a
 * contribution when the mcp built-in is active. They live next to the operations they describe, so this package never
 * imports mcp or the CLI (the runtime built-in already depends on both).
 */

/** One exposure entry: a tool every channel gets, with its CLI spelling and the human rendering, or why there is none. */
export type HostOpenExposureEntry =
  | { readonly _tag: 'Internal'; readonly operation: string; readonly reason: string }
  | {
      readonly _tag: 'Tool'
      readonly operation: string
      readonly title: string
      readonly readOnly: boolean
      readonly destructive?: boolean
      readonly cli: { readonly path: ReadonlyArray<string>; readonly positional?: ReadonlyArray<string> }
      readonly render: { readonly _tag: 'Text'; readonly lines: ReadonlyArray<unknown> }
    }

/** `notre machine editors`: one row per editor this machine has, the preferred one marked, and the command that opens one. */
export const hostOpenExposureEntries = [
  {
    _tag: 'Tool',
    operation: 'machine.editors',
    title: 'Editors on this machine',
    readOnly: true,
    cli: { path: ['machine', 'editors'] },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'editors',
          lines: ['{id|pad:16}{label}'],
          empty: 'no editor was found: install one whose command-line tool is on PATH, then run `notre machine editors` again',
        },
        '[[preferred: {preferred}]]',
        { when: '{editors|count|map:0=,*=1}', lines: ['next: notre machine open <thread> <editor> [--path <file>] [--line <n>]'] },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'machine.open',
    title: 'Open a thread in an editor',
    readOnly: false,
    cli: { path: ['machine', 'open'], positional: ['thread', 'editor'] },
    render: { _tag: 'Text', lines: ['opened {target} in {editor}'] },
  },
  {
    _tag: 'Internal',
    operation: 'machine.openUrl',
    reason: "a link pressed in the installed app; a person's shell has `open`, and an agent must not send addresses to the person's signed-in browser",
  },
  {
    _tag: 'Tool',
    operation: 'machine.where',
    title: 'Where a thread works',
    readOnly: true,
    cli: { path: ['machine', 'where'], positional: ['thread'] },
    render: { _tag: 'Text', lines: ['[[{machine}  ]]{folder}', '[[editor: {editor}]]'] },
  },
] as const satisfies ReadonlyArray<HostOpenExposureEntry>
