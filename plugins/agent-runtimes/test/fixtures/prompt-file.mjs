// oxlint-disable-next-line no-restricted-imports -- a stand-in for a CLI is a plain Node script: it reads the file its prompt names.
import { readFileSync } from 'node:fs'

/**
 * What a stand-in was asked. A message too long for a command line waits in a file the prompt names (`LongPrompt`): the
 * agent reads it, and this says how much it read instead of printing it all.
 */
export const promptOf = asked => {
  const file = /whole in the file (\S+message\.md)/u.exec(asked)?.[1]
  if (file === undefined) return asked
  const read = readFileSync(file, 'utf8')

  return `[from file, ${read.length} characters, ends with ${read.slice(-12)}]`
}
