/**
 * A model as a thread row names it beside its maker's logo (owner 2026-12-20): the logo already says who made it, so
 * the name drops the runtime and maker words and reads its version as one (`claude-code/claude-opus-5-5` → `Opus 5.5`,
 * `deepseek-v4-1-flash-1017` → `V4.1 Flash`). The row's tip keeps the whole id.
 */
const makers = ['claude', 'anthropic', 'deepseek', 'gemini', 'google', 'mistral', 'qwen', 'meta', 'llama', 'grok', 'xai', 'moonshot', 'kimi', 'zai', 'glm']
const upper = new Set(['gpt', 'glm', 'gpt-oss', 'r1', 'k2'])

export const modelShortName = (id: string): string => {
  const name = id.slice(id.lastIndexOf('/') + 1)
  const words = name
    // A release date (`-20251001`, `-1017`) says nothing the version does not.
    .replace(/-(\d{8}|\d{4})$/u, '')
    // `5-5` and `v4-1` are one version: `5.5`, `v4.1`.
    .replace(/(\d)-(?=\d)/gu, '$1.')
    .split(/[-_\s]+/u)
    .filter(word => word !== '')
  const kept = words.length > 1 && makers.includes(words[0]?.toLowerCase() ?? '') ? words.slice(1) : words
  return kept.map(word => (upper.has(word.toLowerCase()) ? word.toUpperCase() : word.charAt(0).toUpperCase() + word.slice(1))).join(' ')
}

/** The runtime an agent-made row came from, by name: `Claude Code` for `claude-code`. */
const agentNames = new Map([
  ['claude-code', 'Claude Code'],
  ['codex', 'Codex'],
  ['opencode', 'OpenCode'],
  ['vibe', 'Vibe'],
  ['gemini', 'Gemini CLI'],
  ['agy', 'Antigravity'],
])

export const agentShortName = (agent: string): string => agentNames.get(agent) ?? agent
