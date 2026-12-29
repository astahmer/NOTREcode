/**
 * The skills that come from claude.ai (`anthropic-skills:*`), listed to Claude Code by name, without their descriptions,
 * when `agent-runtimes.claudeAiSkillsByName` is on (`skillOverrides`, `protocols.ts`). A body loads on use either way;
 * with this on, Claude Code sees only the name when it picks a skill by itself. Our own skills are left as they are.
 */
export const claudeAiSkillNames = [
  'anthropic-skills:android-widget-builder',
  'anthropic-skills:built-in-browser',
  'anthropic-skills:chrome-browser',
  'anthropic-skills:computer-use',
  'anthropic-skills:deep-research',
  'anthropic-skills:docs',
  'anthropic-skills:docx',
  'anthropic-skills:google-workspace',
  'anthropic-skills:import-memory',
  'anthropic-skills:iphone-widget-builder',
  'anthropic-skills:morning',
  'anthropic-skills:pdf',
  'anthropic-skills:pptx',
  'anthropic-skills:skill-creator',
  'anthropic-skills:xlsx',
] as const

/**
 * Whether a session runs with the names. A session that opens now takes the value the thread asked for. One that already
 * exists keeps the value it was opened with; a session with no stored value was opened before the setting, so it is off.
 * Changing the arguments of a session that exists makes Claude Code write its whole prompt cache again, so it never changes.
 */
export const skillNamesOnlyFor = (input: { readonly opening: boolean; readonly asked: boolean | undefined; readonly kept: boolean | undefined }) =>
  input.opening ? input.asked === true : input.kept === true
