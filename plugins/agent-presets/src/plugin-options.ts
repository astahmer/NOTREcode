import { Schema } from 'effect'
import { AgentPreset, PresetChoice, PresetId } from './contracts.ts'

/** The plugin configuration (`plugins.builtin.agent-presets.config`). */
export const AgentPresetsOptions = Schema.Struct({
  /**
   * The preset a thread without its own runs with: unset (default) leaves every thread as the agent loop configures it.
   * A thread chooses its own with `notre presets set <id> <thread>` (the thread value of this same setting); a thread value
   * `none` opts that thread out of the default.
   */
  preset: Schema.optionalKey(PresetChoice).annotate({
    description:
      'The preset a thread without its own runs with: unset (default) leaves every thread as the agent loop configures it. A thread chooses its own with `notre presets set <id> <thread>` (the thread value of this same setting); a thread value `none` opts that thread out of the default.',
  }),
  /** Presets as config, below the home and project files and above the built-ins. */
  presets: Schema.optionalKey(Schema.Array(AgentPreset)).annotate({
    description: 'Presets as config, below the home and project files and above the built-ins.',
  }),
  /**
   * Load Claude Code subagent files (`~/.claude/agents/*.md` and a trusted project's `.claude/agents/*.md`) as agent
   * presets. Off by default: only what a NOTREclaude pack or a person turns on is read.
   */
  claudeAgents: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Load Claude Code subagent files (`~/.claude/agents/*.md` and a trusted project's `.claude/agents/*.md`) as agent presets. Off by default.",
    default: false,
  }),
  /** The preset picker in the web thread header. On by default. */
  picker: Schema.optionalKey(Schema.Boolean).annotate({ description: 'The preset picker in the web thread header. On by default.', default: true }),
  /**
   * The preset ids `agentPresets.disable` hid: they stay listed (so the Agents panel can offer Enable) and are no longer
   * a choice. Config, not a file, so the list exports with the person's profile. Written through the config plugin.
   */
  disabled: Schema.optionalKey(Schema.Array(PresetId)).annotate({
    description:
      'The agent preset ids that are hidden from every choice but stay listed so they can be enabled again. Hidden by `notre presets disable` and shown again by `notre presets enable`; empty by default.',
    default: [],
  }),
})
export type AgentPresetsOptions = typeof AgentPresetsOptions.Type
