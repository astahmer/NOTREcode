/** US monthly list prices, keyed by the exact plan reported by the provider's CLI.
 * Codex maps the three Pro identifiers to Pro 100/200/500 in codex-rs/tui/src/subscription.rs.
 * https://github.com/openai/codex/blob/main/codex-rs/tui/src/subscription.rs
 * Never infer a tier from a display name, usage limits or the account id.
 */
const pro = 'https://help.openai.com/en/articles/9793128-about-chatgpt-pro-tiers'
const claude = 'https://claude.com/pricing'

// Older Claude CLI status reports both as max. Anthropic now calls Max 20× Ultra.
export const maxChoices = [
  { multiple: 5, usd: 100, url: 'https://support.claude.com/en/articles/11049741-what-is-the-max-plan', read: '2026-12-27' },
  { multiple: 20, usd: 200, url: 'https://support.claude.com/en/articles/17728952-what-is-the-ultra-plan', read: '2026-12-27' },
] as const

export const subscriptionPrices = [
  { provider: 'codex', plan: 'free', usd: 0, url: 'https://chatgpt.com/pricing/', read: '2026-12-27' },
  { provider: 'codex', plan: 'go', usd: 8, url: 'https://openai.com/index/introducing-chatgpt-go/', read: '2026-12-27' },
  { provider: 'codex', plan: 'plus', usd: 20, url: 'https://help.openai.com/en/articles/6950777-what-is-chatgpt-plus', read: '2026-12-27' },
  { provider: 'codex', plan: 'prolite', usd: 100, url: pro, read: '2026-12-27' },
  { provider: 'codex', plan: 'pro', usd: 200, url: pro, read: '2026-12-27' },
  { provider: 'codex', plan: 'promax', usd: 500, url: pro, read: '2026-12-27' },
  { provider: 'claude', plan: 'free', usd: 0, url: claude, read: '2026-12-27' },
  { provider: 'claude', plan: 'pro', usd: 20, url: claude, read: '2026-12-27' },
] as const
