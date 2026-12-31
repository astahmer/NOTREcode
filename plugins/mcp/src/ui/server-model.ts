import { Schema, type Types } from 'effect'
import { type HttpServer, ServerConfig, type ServerConfigReport, type ServerStatus, type StdioServer } from '../contracts/servers.ts'

/**
 * What the MCP servers view decides without a kernel: the failed-first order and the one status line of dshfiles' quick
 * panel, the command line split to argv without a shell (ported from dshfiles' `mcp-servers/src/command-line.ts`), and
 * the form that becomes `mcp.servers.add`'s `ServerConfig`. Credentials are only ever `secret:` references, as dshfiles'
 * editor keeps them: a raw value never sits in a field a screenshot shows.
 */

/** Where a state sits: what needs a person first. */
const stateRank = { failed: 0, unsupported: 1, untrusted: 1, disconnected: 2, connected: 3 } satisfies Readonly<Record<ServerStatus['state'], number>>

const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? '' : 's'}`

/** A server switched off sits after every live one: nobody needs to act on it. */
const rankOf = (row: ServerStatus) => (row.enabled ? stateRank[row.state] : 4)

const sorted = (rows: ReadonlyArray<ServerStatus>): ReadonlyArray<ServerStatus> =>
  rows.toSorted((left, right) => rankOf(left) - rankOf(right) || left.name.localeCompare(right.name))

/** How a server stands in a person's words: the plugin's `problem` when it is not connected, never the raw error. */
const statusLine = (row: ServerStatus): string => {
  if (!row.enabled) return 'Off'
  if (row.state === 'connected') return `Connected · ${plural(row.operations.length, 'tool')}`
  if (row.state === 'unsupported') return row.problem?.summary ?? 'Unsupported'
  if (row.state === 'untrusted') return row.problem?.summary ?? 'Project not trusted'
  return row.problem?.summary ?? (row.state === 'disconnected' ? 'Disconnected' : 'Couldn’t connect')
}

const summary = (rows: ReadonlyArray<ServerStatus>): string => {
  const connected = rows.filter(row => row.state === 'connected')
  return `${connected.length} of ${rows.length} connected · ${plural(
    connected.reduce((sum, row) => sum + row.operations.length, 0),
    'tool',
  )}`
}

/** The tool names a server registered: its operation ids without the `mcp.<server>.` prefix. */
const toolNames = (row: ServerStatus): ReadonlyArray<string> => row.operations.map(operation => operation.slice(`mcp.${row.name}.`.length))

const matching = (rows: ReadonlyArray<ServerStatus>, search: string): ReadonlyArray<ServerStatus> => {
  const needle = search.trim().toLowerCase()
  return needle === '' ? rows : rows.filter(row => row.name.toLowerCase().includes(needle) || row.target.toLowerCase().includes(needle))
}

type Parsed = { readonly _tag: 'Parsed'; readonly argv: ReadonlyArray<string> } | { readonly _tag: 'Refused'; readonly message: string }

const refused = (message: string): Parsed => ({ _tag: 'Refused', message })

/** Display text to argv, never through a shell: quotes and backslashes group words, nothing expands. */
const parseCommandLine = (source: string): Parsed => {
  if (source.length > 8192) return refused('The command is too long.')
  const words: Array<string> = []
  let word = ''
  let quote: 'single' | 'double' | undefined
  let escaped = false
  let started = false
  for (const char of source) {
    if (escaped) {
      word += char
      escaped = false
      started = true
    } else if (char === '\\' && quote !== 'single') {
      escaped = true
      started = true
    } else if (quote !== undefined) {
      if ((quote === 'single' && char === "'") || (quote === 'double' && char === '"')) quote = undefined
      else word += char
      started = true
    } else if (char === "'" || char === '"') {
      quote = char === "'" ? 'single' : 'double'
      started = true
    } else if (/\s/u.test(char)) {
      if (started) words.push(word)
      word = ''
      started = false
    } else {
      word += char
      started = true
    }
  }
  if (escaped) return refused('The command ends with an unfinished escape.')
  if (quote !== undefined) return refused('The command has an unfinished quote.')
  if (started) words.push(word)
  if (words.length === 0 || words[0] === '') return refused('Enter a command.')
  if (words.length > 129 || words.some(value => value.length > 4096)) return refused('The command has too many or too long arguments.')
  return { _tag: 'Parsed', argv: words }
}

const formatCommandLine = (words: ReadonlyArray<string>): string =>
  words.map(word => (/^[A-Za-z0-9_./:@%+=,-]+$/u.test(word) ? word : `"${word.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`)).join(' ')

const secretOption = /(?:^|[-_])(?:api[-_]?key|access[-_]?token|token|secret|password|passwd|credential|authorization|bearer)(?:$|[-_])/iu
const knownToken = /(?:\bbearer\s+|\b(?:gh[pousr]_|github_pat_|sk-[A-Za-z0-9_-]{20,}|xox[baprs]-))[A-Za-z0-9._~+/-]{12,}={0,2}/iu

/** A credential typed into the arguments (`--api-key sk-…`, a token, a URL with a password): it belongs in a reference. */
const hasInlineCredential = (argv: ReadonlyArray<string>): boolean =>
  argv.some((value, index) => {
    if (knownToken.test(value) || /^-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/u.test(value)) return true
    const equals = value.indexOf('=')
    const option = (equals < 0 ? value : value.slice(0, equals)).replace(/^-+/u, '')
    if (value.startsWith('-') && secretOption.test(option) && (equals >= 0 || argv[index + 1] !== undefined)) return true
    return URL.canParse(value) && /^https?:/iu.test(value) && new URL(value).password !== ''
  })

/** One environment variable (a command) or header (a URL), named and pointed at a secret reference. */
const ReferenceRow = Schema.Struct({ name: Schema.String, reference: Schema.String })
type ReferenceRow = typeof ReferenceRow.Type

/** The add and edit form as data: the page keeps it in the view's Model, so a reload of the view loses only a draft. */
export const ServerForm = Schema.Struct({
  mode: Schema.Literals(['add', 'edit']),
  name: Schema.String,
  transport: Schema.Literals(['stdio', 'http']),
  commandLine: Schema.String,
  cwd: Schema.String,
  url: Schema.String,
  rows: Schema.Array(ReferenceRow),
  /** Names the stored server held as plain text: their reference starts empty and must be picked before saving. */
  plain: Schema.Array(Schema.String),
  /** What the form does not show, kept as stored on an edit. */
  tools: Schema.optionalKey(Schema.Array(Schema.String)),
  subscribe: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type ServerForm = typeof ServerForm.Type

export type FormField = 'name' | 'commandLine' | 'cwd' | 'url' | 'rows'
interface FormIssue {
  readonly field: FormField
  readonly message: string
}

const blankForm = (): ServerForm => ({ mode: 'add', name: '', transport: 'http', commandLine: '', cwd: '', url: '', rows: [], plain: [] })

const rowsOf = (values: Readonly<Record<string, string>> | undefined, plain: ReadonlyArray<string>): ReadonlyArray<ReferenceRow> =>
  Object.entries(values ?? {}).map(([name, reference]) => ({ name, reference: plain.includes(name) ? '' : reference }))

/** An edit's starting form: the stored server as `mcp.servers.config` reports it, never a placeholder for a plain value. */
/** What a stored server holds that the form does not show, carried through an edit unchanged. */
type KeptFields = Types.Mutable<Pick<ServerConfig, 'tools' | 'subscribe'>>

const keptOf = (server: Pick<ServerConfig, 'tools' | 'subscribe'>): KeptFields => {
  const kept: KeptFields = {}
  if (server.tools !== undefined) kept.tools = server.tools
  if (server.subscribe !== undefined) kept.subscribe = server.subscribe
  return kept
}

const formOf = (report: ServerConfigReport): ServerForm => {
  const server = report.server
  const base = { ...blankForm(), ...keptOf(server), mode: 'edit' as const, name: server.name, plain: report.redacted }
  if (server.transport._tag === 'Http') return { ...base, url: server.transport.url, rows: rowsOf(server.transport.headers, report.redacted) }
  return {
    ...base,
    transport: 'stdio',
    commandLine: formatCommandLine([server.transport.command, ...(server.transport.args ?? [])]),
    cwd: server.transport.cwd ?? '',
    rows: rowsOf(server.transport.env, report.redacted),
  }
}

const secretReference = /^secret:[A-Za-z0-9_]+$/u
const serverName = /^[a-z0-9][a-z0-9_-]{0,31}$/u
const loopback = new Set(['127.0.0.1', 'localhost', '[::1]'])

const rowIssues = (form: ServerForm): ReadonlyArray<FormIssue> => {
  const rows = form.rows.map(row => ({ name: row.name.trim(), reference: row.reference.trim() })).filter(row => row.name !== '' || row.reference !== '')
  const what = form.transport === 'stdio' ? 'variable' : 'header'
  const names = rows.map(row => row.name)
  const duplicate = names.find((name, index) => names.indexOf(name) !== index)
  const unnamed = rows.some(row => row.name === '')
  const plainLeft = rows.find(row => form.plain.includes(row.name) && row.reference === '')
  const raw = rows.find(row => row.reference !== '' && !secretReference.test(row.reference))
  const missing = rows.find(row => row.reference === '')
  if (unnamed) return [{ field: 'rows', message: `Name every ${what}.` }]
  if (duplicate !== undefined) return [{ field: 'rows', message: `${duplicate} is named twice: keep one.` }]
  if (plainLeft !== undefined)
    return [{ field: 'rows', message: `${plainLeft.name} was stored as plain text: pick a secret reference for it, or remove the row.` }]
  if (raw !== undefined) return [{ field: 'rows', message: `${raw.name} needs a secret reference (secret:ALIAS), never the value itself.` }]
  if (missing !== undefined) return [{ field: 'rows', message: `Pick a secret reference for ${missing.name}.` }]
  return []
}

const urlIssue = (url: string): ReadonlyArray<FormIssue> => {
  if (!URL.canParse(url)) return [{ field: 'url', message: 'Enter the server’s address, https://…' }]
  const parsed = new URL(url)
  if (parsed.username !== '' || parsed.password !== '') return [{ field: 'url', message: 'Put credentials in a header reference, not in the address.' }]
  if (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && loopback.has(parsed.hostname))) return []
  return [{ field: 'url', message: 'Use https://, or http:// on this machine only (localhost, 127.0.0.1).' }]
}

const decodeConfig = Schema.decodeUnknownResult(ServerConfig)

type Checked = { readonly _tag: 'Valid'; readonly config: ServerConfig } | { readonly _tag: 'Invalid'; readonly issues: ReadonlyArray<FormIssue> }

/** The `ServerConfig` a form saves, or every field a person must fix first. */
const configOf = (form: ServerForm): Checked => {
  const name = form.name.trim()
  const issues: Array<FormIssue> = []
  for (const field of form.transport === 'http' ? (['url'] as const) : (['commandLine', 'cwd'] as const)) {
    if (form[field].includes('(hidden)')) issues.push({ field, message: 'Enter the hidden value again before saving.' })
  }
  if (!serverName.test(name))
    issues.push({ field: 'name', message: 'Use up to 32 lowercase letters, digits, - or _: it prefixes the tools (mcp.<name>.<tool>).' })
  const references = Object.fromEntries(
    form.rows.map(row => [row.name.trim(), row.reference.trim()] as const).filter(([rowName, reference]) => rowName !== '' || reference !== ''),
  )
  const filled = Object.keys(references).length > 0
  const transport = (() => {
    if (form.transport === 'http') {
      issues.push(...urlIssue(form.url.trim()))
      const http: Types.Mutable<typeof HttpServer.Type> = { _tag: 'Http', url: form.url.trim() }
      if (filled) http.headers = references
      return http
    }
    const parsed = parseCommandLine(form.commandLine)
    if (parsed._tag === 'Refused') {
      issues.push({ field: 'commandLine', message: parsed.message })
      return undefined
    }
    if (hasInlineCredential(parsed.argv))
      issues.push({ field: 'commandLine', message: 'Move the credential out of the command into an environment reference.' })
    if (parsed.argv.some(word => word === '~' || word.startsWith('~/')))
      issues.push({ field: 'commandLine', message: 'Use an absolute path: the command runs without a shell, so ~ is not expanded.' })
    const [command = '', ...args] = parsed.argv
    const stdio: Types.Mutable<typeof StdioServer.Type> = { _tag: 'Stdio', command }
    if (args.length > 0) stdio.args = args
    if (filled) stdio.env = references
    if (form.cwd.trim() !== '') stdio.cwd = form.cwd.trim()
    return stdio
  })()
  issues.push(...rowIssues(form))
  if (issues.length > 0) return { _tag: 'Invalid', issues }
  const decoded = decodeConfig({ name, transport, ...keptOf(form) })
  return decoded._tag === 'Success'
    ? { _tag: 'Valid', config: decoded.success }
    : { _tag: 'Invalid', issues: [{ field: 'name', message: 'This server cannot be saved as entered: check each field.' }] }
}

export const ServerModel = {
  sorted,
  statusLine,
  summary,
  toolNames,
  matching,
  parseCommandLine,
  formatCommandLine,
  blankForm,
  formOf,
  configOf,
}
