import { treeRule } from '../rule.ts'

/**
 * The product was renamed to NOTREcode before its first release, with no alias for the old names (AGENTS.md
 * pre-release rule). This rule reads every text file of the repository, notes and recorded evidence included, and finds
 * the old product and bot names, and the old command name as a word. `old-product-name.allow.json` names each file
 * allowed to keep them and why:
 *
 * 1. `externalNames`: a name that lives outside the repository and only changes there (the release runner's label, a
 *    fleet host's checkout path, the Discord bot): rename it outside first, then here.
 * 2. `aboutTheRename`: text about the rename itself (release notes, the rename plan and decision rows).
 * 3. `recordings`: CLI transcripts and captures recorded before the rename; a retake drops its entry.
 */

// Spelled in parts so this file is not a hit of its own.
const oldProduct = new RegExp(['ma' + 'ocode', 'ma' + 'obot'].join('|'), 'iu')
// The command is lower case only: an upper-case shell variable of that name in a recorded script is not the command.
const oldCommand = new RegExp(String.raw`\b${'ma' + 'o'}\b`, 'u')
const holdsOldName = (text: string) => oldProduct.test(text) || oldCommand.test(text)

const scanned = /\.(?:ts|tsx|mts|js|jsx|mjs|cjs|json|jsonc|ndjson|md|mdx|txt|ya?ml|sh|toml|nix|html|css|svg|service|plist)$/u

/** One machine's own list of test workers: never tracked, and it names that machine's folders. */
const workers = '.notrecode/test-workers.json'

/** Every line that holds an old name, as `line: text`. */
export const oldProductName = treeRule({
  id: 'old-product-name',
  reads: path => scanned.test(path) && path !== workers,
  scan: file => {
    if (!holdsOldName(file.text)) return undefined
    return file.text.split('\n').flatMap((line, index) => (holdsOldName(line) ? [`${index + 1}: ${line.trim().slice(0, 160)}`] : []))
  },
})
