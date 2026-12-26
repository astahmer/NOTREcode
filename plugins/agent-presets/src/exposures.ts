import type { Exposure } from '@notrecode/runtime-contracts/exposure'
import {
  agentPresetsCreate,
  agentPresetsDisable,
  agentPresetsEnable,
  agentPresetsList,
  agentPresetsReach,
  agentPresetsRemove,
  agentPresetsResolve,
  agentPresetsSet,
  agentPresetsShow,
  agentPresetsUpdate,
} from './contracts.ts'

/** A thread id argument that falls back to the thread of the agent turn the command runs in. */
const thread = { field: 'threadId', env: 'NOTRE_THREAD_ID' }
const presetIds = { list: agentPresetsList.id, rows: 'presets' }
const entryLines = [
  '{id}\t{name}\t{source}[[ (shadows {shadows|join:, })]]',
  '{description}',
  '[[model     {model}]]',
  '[[approvals {approvals}]]',
  '[[steps     {budget.maxSteps}]]',
  '[[tags      {tags|join:, }]]',
  '[[file      {file}]]',
]

/**
 * `notre presets list|show|create|update|remove|set|resolve`, the agent and MCP tools and the web palette, from these
 * entries. Every command boots the core profile only (`set` adds the config built-in that writes the choice): presets are
 * files and config, no agent loop needed to edit them.
 */
export const agentPresetsExposures: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: agentPresetsList.id,
    title: 'Agent presets',
    cli: { path: ['presets', 'list'], capabilities: [] },
    render: {
      _tag: 'Text',
      lines: [
        { each: 'presets', lines: ['{id|pad:12}{source|pad:9}{name} · {description}[[ (disabled)]]'], empty: 'no presets.' },
        '[[default: {default}]]',
        { when: '{skipped|count|unless:0}', lines: ['', { each: 'skipped', lines: ['skipped {file}: {reason}'] }] },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: agentPresetsShow.id,
    title: 'Show agent preset',
    cli: { path: ['presets', 'show'], positional: ['id'], capabilities: [] },
    complete: { id: presetIds },
    render: { _tag: 'Text', lines: [...entryLines, '', '{instructions}'] },
  },
  {
    _tag: 'Tool',
    operation: agentPresetsCreate.id,
    title: 'Create agent preset',
    cli: { path: ['presets', 'create'], capabilities: [] },
    render: { _tag: 'Text', lines: ['created {id} in {source}: {file}'] },
  },
  {
    _tag: 'Tool',
    operation: agentPresetsUpdate.id,
    title: 'Update agent preset',
    cli: { path: ['presets', 'update'], positional: ['id'], capabilities: [] },
    complete: { id: presetIds },
    render: { _tag: 'Text', lines: ['updated {id} in {source}: {file}'] },
  },
  {
    _tag: 'Tool',
    operation: agentPresetsRemove.id,
    title: 'Remove agent preset',
    destructive: true,
    cli: { path: ['presets', 'remove'], positional: ['id'], capabilities: [] },
    complete: { id: presetIds },
    render: {
      _tag: 'Text',
      lines: [
        '{confirmed|map:true=;false=removing nothing (preview); run it with --confirm}',
        'removed {file}[[; {id} now comes from {now}]][[; no preset {id} remains]]',
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: agentPresetsDisable.id,
    title: 'Hide agent preset',
    cli: { path: ['presets', 'disable'], positional: ['id'], capabilities: ['config'] },
    complete: { id: presetIds },
    render: {
      _tag: 'Text',
      lines: [
        '{confirmed|map:true=;false=preview: run it again with --confirm to hide it}',
        '{changed|map:true={id} is now hidden|false={id} was already hidden}; hidden: {disabled|default:none}',
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: agentPresetsEnable.id,
    title: 'Show agent preset',
    cli: { path: ['presets', 'enable'], positional: ['id'], capabilities: ['config'] },
    complete: { id: presetIds },
    render: { _tag: 'Text', lines: ['{changed|map:true={id} is a choice again|false={id} was not hidden}; hidden: {disabled|default:none}'] },
  },
  {
    _tag: 'Tool',
    operation: agentPresetsSet.id,
    title: 'Choose agent preset',
    cli: { path: ['presets', 'set'], positional: ['preset', thread], capabilities: ['config'] },
    complete: { preset: presetIds },
    render: {
      _tag: 'Text',
      lines: ['{scope}[[ {threadId}]]\tpreset {preset|default:none} (was {previous|default:none}); applies from the next turn'],
    },
  },
  {
    _tag: 'Tool',
    operation: agentPresetsResolve.id,
    title: 'Thread agent preset',
    cli: { path: ['presets', 'resolve'], positional: [thread], capabilities: [] },
    render: {
      _tag: 'Text',
      lines: [
        '{selectedBy|map:opted-out=no preset: this thread opted out of the default preset,none=no preset: the thread runs the agent as configured,*=}',
        '[[{preset.id} ({preset.name}) · {selectedBy} · from {source}]]',
        '[[model {preset.model}]]',
        '[[approvals {preset.approvals}]]',
      ],
    },
  },
  {
    _tag: 'Internal',
    operation: agentPresetsReach.id,
    reason: 'the request to change a preset shows it to the person who answers; `presets show` and `presets list` are the exposed reads',
  },
]
