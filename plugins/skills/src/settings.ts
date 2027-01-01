import { Schema } from 'effect'

/** What `plugins.builtin.skills.config` holds. */
export const SkillsSettings = Schema.Struct({
  /**
   * Load Claude Code custom commands (`~/.claude/commands/*.md` and a trusted project's `.claude/commands/*.md`) as
   * human `/name` commands. Off by default: only what a NOTREclaude pack or a person turns on is read.
   */
  claudeCommands: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Load Claude Code custom commands (`~/.claude/commands/*.md` and a trusted project's `.claude/commands/*.md`) as human `/name` commands. Off by default.",
    default: false,
  }),
  menus: Schema.optionalKey(Schema.Literals(['/', '@', 'both', 'off'])).annotate({
    description: 'Show skills in the / menu, the @ menu, both (default), or neither (off).',
  }),
  /** Project folders holding `<name>/SKILL.md`, relative to the project; earlier ones win. Default `.agents/skills`, `.claude/skills`. */
  projectRoots: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)).annotate({
    description: 'Project folders holding `<name>/SKILL.md`, relative to the project; earlier ones win. Default `.agents/skills`, `.claude/skills`.',
  }),
})
export type SkillsSettings = typeof SkillsSettings.Type
