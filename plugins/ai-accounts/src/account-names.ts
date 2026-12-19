import type { AccountKind } from './contracts.ts'

/**
 * The names a person reads an account by. A stored `displayName` is what the person, DSH or an adoption gave; a profile
 * note ("DSH account claude_work; Claude Code's own login, adopted with `notre accounts adopt`") or a route slug
 * (`claude_work_c956f3cb…`) is not a name, so the account is named from its provider and what its id tells apart.
 */

const providerLabels = new Map<string, string>([
  ['claude', 'Claude'],
  ['codex', 'Codex'],
  ['opencode', 'OpenCode'],
  ['copilot', 'Copilot'],
  ['vibe', 'Vibe'],
  ['antigravity', 'Antigravity'],
  ['anthropic', 'Anthropic'],
  ['openai', 'OpenAI'],
  ['deepseek', 'DeepSeek'],
  ['mistral', 'Mistral'],
  ['opencode-go', 'OpenCode Go'],
  ['openrouter', 'OpenRouter'],
  ['commandcode', 'Command Code'],
  ['github-copilot', 'GitHub Copilot'],
])

const capitalized = (text: string) => `${text.slice(0, 1).toUpperCase()}${text.slice(1)}`

interface Named {
  readonly kind: AccountKind
  readonly provider: string | null
}

/** `Claude`, `OpenCode Go`, `Command Code`: the provider as its maker writes it; an unknown one in words. */
const provider = (account: Named): string => {
  const id = account.kind === 'api' ? (account.provider ?? 'api') : account.kind
  return providerLabels.get(id) ?? capitalized(id.replaceAll(/[-_]+/gu, ' '))
}

/**
 * What the account is, as its maker sells it: `OpenCode Go` for a key on the OpenCode Go plan, `Claude` for a Claude login.
 * Only a provider nobody named here reads as an API key, since how it signs in tells a person nothing about what it is.
 */
const product = (account: Named): string => {
  const id = account.kind === 'api' ? account.provider : account.kind
  if (id === null) return 'API key'
  const known = providerLabels.get(id)
  if (known !== undefined) return known
  return account.kind === 'api' ? `${provider(account)} API key` : provider(account)
}

/** DSH's route suffix: 32 hex digits after the last `_`. */
const routeHash = /_[0-9a-f]{32}$/u

/** `Claude work` for `claude-work` or `claude_work_<hash>`; the provider alone when the id says nothing more. */
const fromId = (account: Named & { readonly id: string }): string => {
  const prefix = account.kind === 'api' ? (account.provider ?? '') : account.kind
  const bare = account.id.replace(routeHash, '')
  const rest = prefix !== '' && bare.startsWith(prefix) ? bare.slice(prefix.length) : bare
  const words = rest.replaceAll(/[-_]+/gu, ' ').trim()
  return words === '' ? provider(account) : `${provider(account)} ${words}`
}

/** A sentence about the account rather than its name: a clause break, inline code, or longer than a name runs. */
const describes = (text: string) => text.includes(';') || text.includes('`') || text.length > 48

/** The stored name when it is one, else the name its id gives. */
const readable = (account: Named & { readonly id: string; readonly displayName: string }): string =>
  describes(account.displayName) ? fromId(account) : account.displayName

export class AccountNames {
  static readonly provider = provider
  static readonly product = product
  static readonly fromId = fromId
  static readonly readable = readable
  /** Whether a stored name is a sentence about the account rather than its name (`claude-a` is built from the latter). */
  static readonly describes = describes
}
