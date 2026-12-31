import type { KitEntry } from './kit.ts'
import { Refusal } from './refusal.ts'

const configCommand = ['notre', 'config', 'set', 'workspace.pullRequests.github.secret', 'secret:GITHUB'].join(' ')
const hint = `Enable it with \`${configCommand}\` (the alias, never the token itself), then retry.`

export const refusalKit: KitEntry = {
  id: 'refusal',
  title: 'Refusal',
  group: 'Feedback',
  source: "import { Refusal } from '@notrecode/web-plugin/refusal'",
  covers: ['@notrecode/web-plugin/refusal'],
  description:
    'A read that refused, in the operation’s own words: what happened, the next step with any backticked command drawn as code that wraps at phone width, and Copy for that exact command.',
  keywords: ['error', 'refusal', 'hint', 'command', 'copy', 'code'],
  props: [
    { name: 'message', type: 'string', description: 'What happened.' },
    { name: 'hint', type: 'string', description: 'The one next step; backticks are code, and the first shell command gets a copy button.' },
  ],
  usage: `Refusal.view(h, { message: 'Pull requests need a GitHub token.', hint: '${hint}' })`,
  examples: [
    {
      id: 'command',
      label: 'A hint with a command to copy',
      states: ['error'],
      code: `Refusal.view(h, { message: 'Pull requests need a GitHub token.', hint: '${hint}' })`,
      render: h => Refusal.view(h, { message: 'Pull requests need a GitHub token.', hint }),
    },
  ],
}
