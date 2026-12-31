import { type KitEntry, kitLayout } from './kit.ts'
import { providerIcon } from './provider-icon.ts'

const routes = [
  { agent: 'claude', provider: 'anthropic', model: 'claude-opus-5-5' },
  { agent: 'codex', provider: 'openai', model: 'gpt-6.2-sol' },
  { agent: 'opencode', provider: 'opencode', model: 'deepseek-v4.1-flash' },
  { agent: 'copilot', provider: 'github', model: 'gpt-5' },
  { agent: 'vibe', provider: 'mistral', model: 'devstral' },
  { agent: 'api', provider: 'google', model: 'gemini-3-pro' },
  { agent: 'api', provider: 'unknown', model: 'zeta-7b' },
]

export const providerIconKit: KitEntry = {
  id: 'provider-icon',
  title: 'Provider icon',
  group: 'Display',
  source: "import { providerIcon } from '@notrecode/web-plugin/provider-icon'",
  covers: ['@notrecode/web-plugin/provider-icon'],
  description: "The mark before a model's name: its maker's brand in the brand colour, else the model's first letter in a quiet square.",
  keywords: ['model', 'brand', 'logo', 'avatar'],
  props: [
    { name: 'agent', type: 'string', description: 'The agent CLI: claude, codex, opencode…' },
    { name: 'provider', type: 'string', description: 'The maker.' },
    { name: 'model', type: 'string', description: 'The model id; its first letter when no brand matches.' },
  ],
  usage: "providerIcon(h, { agent: 'claude', provider: 'anthropic', model: 'claude-opus-5-5' })",
  examples: [
    {
      id: 'brands',
      label: 'Every brand, and the fallback letter',
      states: ['variant'],
      code: "providerIcon(h, { agent: 'codex', provider: 'openai', model: 'gpt-6.2-sol' })",
      render: h =>
        h.div
          .class(kitLayout.grid)
          .children(
            ...routes.map(route =>
              h.div
                .key(`${route.agent}/${route.model}`)
                .class(kitLayout.cell)
                .children(providerIcon(h, route), h.span.class(kitLayout.cut).children(route.model)),
            ),
          ),
    },
  ],
}
