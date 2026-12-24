import { treeRule } from '../rule.ts'

const endless = /\bEffect\.forever\b|\bEffect\.repeat\(\s*Schedule\.(?:spaced|fixed|cron|forever|windowed)\b/gu
const comment = /^\s*(?:\*|\/\/|\/\*)/u

/** The endless loops of one source text, comments aside. */
const loopsIn = (text: string) =>
  [...text.matchAll(endless)].filter(match => !comment.test(text.slice(text.lastIndexOf('\n', match.index) + 1, match.index))).length

/**
 * An endless loop in a plugin's server code repeats through `repeatWhileCurrent`, or is listed with its reason.
 *
 * Turning any plugin on or off builds a new generation of every plugin, and a turn still running keeps the old one open,
 * its forked loops included: until 2026-12-24 each such change left one more copy of every background loop at work, and
 * two copies of a sender sent one message twice.
 */
export const setupLoops = treeRule({
  id: 'setup-loops',
  reads: path => /^plugins\/[^/]+\/src\/(?!ui\/|cli\/|tui\/|web\/|web-client\/).*\.ts$/u.test(path),
  scan: file => {
    const count = loopsIn(file.text)
    return count === 0 ? undefined : count
  },
})
