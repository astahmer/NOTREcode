/** The variables a turn's shell commands see, so a nested `notre` call targets the same thread, run and project by default. */
export const contextVariables = ['NOTRE_THREAD_ID', 'NOTRE_AGENT_ID', 'NOTRE_RUN_ID', 'NOTRE_PROJECT', 'NOTRE_WORKSPACE', 'NOTRE_HOME', 'NOTRE_CLI'] as const

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

/** The command with the turn's context exported in front of it, each value quoted. */
const withContext = (values: ReadonlyArray<readonly [(typeof contextVariables)[number], string | undefined]>, command: string) => {
  const exports = values.flatMap(([name, value]) => (value === undefined ? [] : [`export ${name}=${quote(value)};`]))
  return `${exports.join(' ')} ${command}`
}

const contextPrefix = new RegExp(String.raw`^(?:export (?:${contextVariables.join('|')})='(?:[^']|'\\'')*'; )+`, 'u')

/** Both sandboxes run the command as one quoted word after this call; the Linux one has redirections behind it. */
const sandboxedShell = ' /bin/sh -c '

/** One shell word as `quoteShell` writes it. */
const firstWord = /^(?:'[^']*'|\\'|[^\s'])+/u

const unsandboxed = (command: string) => {
  const at = command.indexOf(sandboxedShell)
  if (at === -1) return command
  const word = firstWord.exec(command.slice(at + sandboxedShell.length))?.[0] ?? ''
  return word.startsWith("'") && word.endsWith("'") ? word.slice(1, -1).replaceAll(`'\\''`, "'") : word
}

/**
 * The command as its caller wrote it, out of the one the shell runs: without the turn's exports (`withContext`), and
 * outside the sandbox that wraps it. A background job is named by it, on the page and to its agent.
 */
const of = (ran: string, options: { readonly sandboxed: boolean }) => {
  const command = ran.replace(contextPrefix, '')
  return options.sandboxed ? unsandboxed(command) : command
}

export const WrittenCommand = { withContext, of }
