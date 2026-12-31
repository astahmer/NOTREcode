import type { Exposure } from '@notrecode/runtime-contracts/exposure'
import {
  profilesCreate,
  profilesDiff,
  profilesExport,
  profilesGet,
  profilesImport,
  profilesList,
  profilesRemove,
  profilesUpdate,
  profilesUse,
} from './profile-contracts.ts'

/** The `config` capability: the profile commands boot the settings registry and nothing else. */
const cli = { capabilities: ['config'] }

const diffRow = '  {kind} {key} = {value|json}  [was {base|json} · {baseSource}]'
const diffLines = { each: 'diff', lines: [diffRow], empty: '  (no setting differs from the defaults)' }

/**
 * `+3 plugins`, `+1 plugin`: the render format has no plural, so the count and its own noun are one group whose noun a
 * `map` picks, and a `guard` on the list's first element leaves the whole group out when the list is empty.
 */
const pluginSwitches = (field: 'enables' | 'disables', sign: '+' | '-') =>
  `[[{${field}|first|guard}${sign}{${field}|count} {${field}|count|map:1=plugin,*=plugins}]]`

/**
 * What a row adds over the installation: the composition it is built from, the plugins it switches on or off, the approval
 * mode it sets and the project base a same-named home profile covers — each only when the row has it. The old row named
 * every plugin id and the whole description, which is the 176-cell line nobody could read; those live in
 * `notre profiles show <name>` and in `--json`, and this column answers what a listing is for: which profile, from where,
 * and how much of a change it is.
 */
const adds =
  `[[from {composition} ]]{enables|count|map:0=no plugin switches,*=}` +
  pluginSwitches('enables', '+') +
  pluginSwitches('disables', '-') +
  '[[ approvals {approvals}]]' +
  '{shadowed|yes: (under the home profile)}'

/**
 * Every `profiles.*` operation offered as a tool (agents, MCP, `notre profiles …`, the web palette) with how it prints.
 * Writes say they run only when the person asked; `remove` needs its explicit confirm.
 */
export const profileExposures: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: profilesList.id,
    // `notre profile list` / `notre profile use` are the everyday spelling: one word, the same read and the same write.
    cli: { ...cli, aliases: [['profile', 'list']] },
    render: {
      _tag: 'Table',
      rows: 'profiles',
      // `✓` marks the profile this installation applies; the name starts in the same column on every row, so the mark is
      // a column of its own and never shifts the names.
      columns: [
        { label: 'PROFILE', value: '{active|map:true=✓ ,*=  }{name}' },
        { label: 'SOURCE', value: '{source}' },
        { label: 'ADDS', value: adds },
      ],
      empty: 'no profile is installed; `notre profiles create <name>` writes one',
      // What the table cannot hold: how the active profile was chosen, the layer under every profile, and the read that
      // spells out a row.
      after: [
        '[[active: {active.name} ({active.selectedBy}, {active.source})]]',
        '{active|missing:active: minimal (the defaults)}',
        'base: {base.name} — the built-ins every profile and the project set over',
        '  {base.file}',
        'next: notre profiles show <name> — every setting it changes',
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: profilesGet.id,
    cli: { ...cli, path: ['profiles', 'show'], aliases: [['profiles', 'get']], positional: ['name'] },
    render: {
      _tag: 'Text',
      lines: [
        '{name} · {source}[[ · {file}]][[ · extends {chain|join: → }]]',
        '[[{document.description}]]',
        {
          each: 'contributions',
          sort: 'order',
          lines: ['  {order}. {profile}  {source}[[  {file}]][[  {parts|join:,}]][[  via {via}]]'],
        },
        'differs from the defaults:',
        diffLines,
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: profilesDiff.id,
    cli: { ...cli, positional: ['name'] },
    render: {
      _tag: 'Text',
      lines: ['{name} vs {against|default:defaults}: {count} difference(s)', { each: 'rows', lines: [diffRow], empty: '  (identical)' }],
    },
  },
  {
    _tag: 'Tool',
    operation: profilesCreate.id,
    cli: { ...cli, positional: ['name'], flags: { fromCurrent: 'from-current' } },
    render: { _tag: 'Text', lines: ['{replaced|map:true=replaced,*=created} {name} at {file}', diffLines, { status: '{hint}' }] },
  },
  {
    _tag: 'Tool',
    operation: profilesUse.id,
    cli: { ...cli, positional: ['name'], flags: { thisProject: 'this-project' }, aliases: [['profile', 'use']] },
    render: { _tag: 'Text', lines: ['{key} = {name|default:(defaults)}[[ (was {previous})]]', { status: '{hint}' }] },
  },
  {
    _tag: 'Tool',
    operation: profilesUpdate.id,
    cli: { ...cli, positional: ['name'] },
    render: { _tag: 'Text', lines: ['saved {name} ({place}, {file})', { status: '{hint}' }] },
  },
  {
    _tag: 'Tool',
    operation: profilesExport.id,
    cli: { ...cli, positional: ['name'] },
    render: { _tag: 'Text', lines: ['{document|json}', { status: 'share: {share}' }] },
  },
  {
    _tag: 'Tool',
    operation: profilesImport.id,
    cli: { ...cli, positional: ['share'] },
    render: {
      _tag: 'Text',
      lines: [
        '{applied|map:true=saved,*=preview} {name} → {file}[[{replaces|yes: (replaces the existing one)}]]',
        diffLines,
        '[[not shipped here, skipped at boot: {unknownBuiltins|join:, }]]',
        { status: '{hint}' },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: profilesRemove.id,
    cli: { ...cli, positional: ['name'] },
    render: { _tag: 'Text', lines: ['removed {name} ({file})', '[[cleared: {cleared|join:, }]]', { status: '{hint}' }] },
  },
]
