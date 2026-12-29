import { Schema } from 'effect'

/** The operation a Claude Code turn's code-mode gateway lists alone, and its declaration companion. */
export const codemodeRunId = 'codemode.run'
export const codemodeApiId = 'codemode.api'

/** How Claude Code turns run Claude Opus 5.6: through one code tool (`measured`), or with the normal list (`off`). */
export const CodemodeCliTurns = Schema.Literals(['measured', 'off'])
export type CodemodeCliTurns = typeof CodemodeCliTurns.Type

/** The runtime and model pairs measured with code mode on real tasks: only these get the one-tool list. */
const measuredCodemodeTurns: ReadonlyArray<{ readonly runtime: string; readonly model: string }> = [{ runtime: 'claude-code', model: 'claude-opus-5-6' }]

/** Whether a turn of this runtime and model was measured with code mode; an unknown or missing model is not. */
export const measuredCodemodeTurn = (options: { readonly runtime: string; readonly model: string | null | undefined }) =>
  options.model !== null && options.model !== undefined && measuredCodemodeTurns.some(pair => pair.runtime === options.runtime && pair.model === options.model)

/** Whether one turn gets the one-tool code-mode gateway: a local turn with a gateway, the measured pair, the setting and the plugin loaded. */
export const codemodeTurnFor = (options: {
  readonly runtime: string
  readonly model: string | null | undefined
  readonly setting: CodemodeCliTurns
  readonly loaded: boolean
  readonly local: boolean
  readonly isolated: boolean
  readonly gateway: boolean
}) =>
  options.local &&
  !options.isolated &&
  options.gateway &&
  options.loaded &&
  options.setting === 'measured' &&
  measuredCodemodeTurn({ runtime: options.runtime, model: options.model })

/**
 * The one listed tool's description for a Claude Code turn in code mode: the tested text that fits under Claude Code's
 * about-2,000-character cut. A unit test keeps it under 1,900 characters.
 */
export const codemodeCodeDescription = [
  'Runs a short program: the body of an async TypeScript function that calls `await tools.<area>.<name>(input)` and returns only the small JSON result you need. One program can make many calls: loop, use Promise.all, filter and add up in code. A failed call throws with a hint. No imports, files or network except through `tools`.',
  'Everyday tools, use without searching:',
  'threads.list({ limit?, cursor?, includeArchived? }) → { threads: [{ id, title, archivedAt }], next }',
  'threads.get({ thread })',
  'threads.create({ title }) → { id }',
  'messages.list({ thread, limit?, cursor?, order? }) → { messages: [{ id, parts: [{ _tag: "Text", text }] }], next }',
  'messages.send({ thread, parts: [{ _tag: "Text", text }] })',
  'runs.get({ runId })',
  'inbox.list({})',
  'runtime.info({})',
  'If a text names a NOTREcode tool such as `agents_send`, call it here as `tools.agents.send(input)`.',
  'For anything else first `return await search("a few words")`: it answers the declarations of the best matches.',
  'Areas: accounts activity agent agentPresets agents annotations approvals artifacts branchMap catchUp checkpoints clients code compositions config context decide decisions delegation disk docklayout drafts envelopes events fork fs goals guards handoff harness health host improve inbox installation instructions integrations keepAwake landing leftovers mcp memory messages models notifications notreui onboarding operations packs participants plans plugins presets processes profiles projectScripts projects questions releases reviews runs runtime secrets serve server servers sessions sharing skills terminal thread threads todos toolchain toolkit tools triggers trust tui turns ui usage vcs viewer wake watchtower web workflows workspace workspaces workstream',
].join('\n')
