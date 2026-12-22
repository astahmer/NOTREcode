import { Effect, Option, Runtime, Schema } from 'effect'
import type { ShotStep } from './drive.ts'

export class UsageError extends Schema.TaggedError<UsageError>()('UsageError', { message: Schema.String, hint: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 2
  override readonly [Runtime.errorReported] = false
}

export interface Parsed {
  readonly command: string | undefined
  readonly flags: ReadonlyMap<string, string>
  /** `--click`, `--select`, `--type`, `--role` and `--press` in the order they were given: one ordered list per viewport. */
  readonly steps: ReadonlyArray<ShotStep>
  /** `--config key=value`, every one in order: `up` writes each through `notre config set` before the server boots. */
  readonly configs: ReadonlyArray<string>
  readonly switches: ReadonlySet<string>
  readonly rest: ReadonlyArray<string>
}

export const usage = `node verification/src/scratch/main.ts <command> [flags]

One scripted scratch notrecode instance: web + kernel on --port 0, its own NOTRECODE_HOME, the scripted model (no tokens).

  smoke [--evidence <dir>] [--turns <file>] [--url <url> --token secret:ALIAS]
                                           up → doctor → drive CLI and web → screenshots → down; the skill's own proof.
                                           With --url: doctor the remote installation, create a thread over HTTP, capture
                                           desktop + phone, archive it; nothing is started or torn down there
  up [--evidence <dir>] [--turns <file>] [--owner <pid>] [--lease-minutes <n>] [--project <dir>] [--host <address>]
                                           start one; prints its --dir and URL (state in <dir>/state.json, mode 600).
                                           Reaps abandoned instances first (see gc). The owner is --owner, else the nearest
                                           caller that is not a \`sh -c\` wrapper or a script runner (your agent or shell);
                                           the lease (default 2 h) is renewed by every command that names --dir, and a
                                           watchdog in the instance's process group stops it once the owner is gone or
                                           the lease runs out (watch.log says which)
  renew --dir <dir>                        renew the lease without doing anything else (a long browser session)
  gc [--dry-run] [--tmp <dir>]             stop and delete every scratch instance whose owner process is gone or whose
                                           lease expired: exactly its recorded process group, through \`down\`
  doctor --dir <dir>                       read-only health: process group, page, home, scripted model
  notre --dir <dir> [--pass-env NAME,…] -- <notre args…>
                                           run the real CLI on the scratch home; appended to <evidence>/cli.txt;
                                           --pass-env hands this call those variables too, as up does
  shot --dir <dir> --name <n> [--at /path] [--expect <text>] [--click <text>]
                                           [--select <css>] [--type <css>=<text>] [--role <role>:<name>] [--press <key>]
                                           [--phone-tap <button>] [--storage <key>=<value>]
                                           [--viewport desktop|phone|both]
                                           full-page screenshots <evidence>/<n>-<viewport>.webp;
                                           --click/--select/--type/--role run in the order given, on every viewport, before
                                           the shot; --click opens what that text names first (a sidebar thread, so its
                                           timeline is shown); --select clicks the one visible element that CSS selector
                                           matches; --type fills that one visible element and types the text after the
                                           first = ('#search=foo'; text that holds one is quoted, "#search='a=b'"), so a
                                           filter or a search box opens filtered before the shot; --role clicks the one
                                           visible element with that ARIA role and exact accessible name (like
                                           --role tab:Usage); all of them search the topmost open dialog first when one
                                           is open, and fail naming the selector/role unless exactly one visible
                                           element matches; --press presses one key (ArrowDown) on whatever has the
                                           focus, in the same ordered list; --storage writes that
                                           localStorage entry and reloads the page, so a device-kept
                                           state (a column's width) holds before the next step;
                                           --phone-tap Threads opens the phone's thread list first
  shot --dir <dir> --feature <plugin>/<id> [--update]
                                           walk the feature's \`reach\` (at/expect/phoneTap) at both viewports, name the
                                           pair <plugin>-<id>; --update copies it onto the feature's screenshot proof
  shot --url <url> --token secret:ALIAS …  drive an already-running \`notre serve\` on another machine (e.g. over Tailscale):
                                           --name/--feature, --at, --expect, --click, --select, --type, --role, --phone-tap and
                                           --viewport work as above.
                                           The remote web page is used as is when it serves the app; otherwise the repo's
                                           web app is served locally against that transport. The token is read from
                                           $NOTRECODE_SECRET_<ALIAS> and never printed
  record --dir <dir> [--minutes <n>] [--thread-tabs <n>] [--switch-every <seconds>] [--no-host-panel] [--out <dir>]
                                           record the open session for N minutes (default 1) with its thread list,
                                           Host panel (closed with --no-host-panel) and N thread tabs (default 3): Playwright's redacted HAR and
                                           DevTools WebSocket frames become <out>/traffic.json, network.har,
                                           summary.md and summary.json (default verification/results/traffic/<time>)
  record --url <web-url> …                 the same recording against a page another \`notre serve\` serves
  down --dir <dir> [--dry-run]             stop its process group, delete the scratch dir, prove nothing is left
  map --check [--registry <ops.json>]      fail when the feature map and the operation registry drift (every built-in on:
                                           \`notre ops --json\` + \`tools.list {scope: all}\`; --registry reads a saved listing,
                                           --registry-out saves the one it used). The registry read is cached on the
                                           registry's sources: --no-cache boots it again
  map --fix [--map <file>]                 write the map's registry columns from that same listing — the operations cell
                                           of every row, sorted, one row per feature even when a conflict left two, and a
                                           TODO row for a namespace nobody mapped — then check it. Never merge a
                                           conflicted map by hand: run this

--dir defaults to $NOTRECODE_VERIFY_DIR. --json prints the result as JSON. Evidence defaults to verification/results/scratch/<time>/.
--turns <file> replays that JSON array of turns instead of the default scripted replies, so a {"toolCalls": […]} turn draws a real tool row.
--pass-env NAME[,NAME…] on up also hands the server those variables from this shell (secret:ALIAS reads NOTRECODE_SECRET_ALIAS), e.g. a bot token for a live proof; values are never printed.
--config key=value on up (repeatable) writes that setting into the scratch home with \`notre config set\` before the server boots, so a plugin configured at boot starts with it; an unknown key or an invalid value is refused before anything starts, and no value is printed.
--project <dir> on up boots the server on that folder, so the project-scoped built-ins (file and shell tools, the Files panel) load; without it the instance has no project.
--host <address> on up binds the instance there instead of 127.0.0.1, e.g. this machine's Tailscale IP (\`tailscale ip -4\`) so a phone or another computer on the tailnet opens it; the page carries its token, so never a public address.
--url only drives a remote installation: it is refused by up, down, doctor, notre, map and processes, which own a local scratch instance.`

const valued = new Set([
  '--dir',
  '--evidence',
  '--name',
  '--at',
  '--expect',
  '--click',
  '--select',
  '--type',
  '--press',
  '--storage',
  '--role',
  '--phone-tap',
  '--viewport',
  '--feature',
  '--registry',
  '--map',
  '--registry-out',
  '--ready-timeout-ms',
  '--turns',
  '--pass-env',
  '--config',
  '--url',
  '--token',
  '--owner',
  '--lease-minutes',
  '--tmp',
  '--project',
  '--host',
  '--minutes',
  '--seconds',
  '--thread-tabs',
  '--switch-every',
  '--out',
])
const switched = new Set(['--json', '--dry-run', '--check', '--fix', '--update', '--help', '--no-cache', '--no-host-panel'])

/** Commands that own a local scratch instance and have no remote equivalent. */
const localOnlyCommands: ReadonlySet<string> = new Set(['up', 'down', 'doctor', 'notre', 'map', 'processes', 'gc', 'renew'])

/** `<plugin>/<id>` as `--feature` takes it: the slash is the whole shape, and a bare id is the mistake to name. */
export const splitFeature = (value: string) => {
  const slash = value.indexOf('/')
  if (slash <= 0 || slash === value.length - 1) return Option.none<readonly [string, string]>()
  return Option.some([value.slice(0, slash), value.slice(slash + 1)] as const)
}

/** `<role>:<name>` as `--role` takes it (`tab:Usage`): a bare role, or an empty half, is the mistake to name. */
const splitRole = (value: string) => {
  const colon = value.indexOf(':')
  if (colon <= 0 || colon === value.length - 1) return Option.none<readonly [string, string]>()
  const role = value.slice(0, colon)
  const name = value.slice(colon + 1)
  if (role.trim() === '' || name.trim() === '') return Option.none<readonly [string, string]>()
  return Option.some([role, name] as const)
}

/**
 * `<selector>=<text>` as `--type` takes it. The first `=` splits the two, so text that itself holds one is quoted
 * (`#search='a=b'`) and loses that pair of quotes; a missing or empty selector is the mistake to name.
 */
const splitType = (value: string) => {
  const equals = value.indexOf('=')
  if (equals === -1) return Option.none<readonly [string, string]>()
  const selector = value.slice(0, equals).trim()
  if (selector === '') return Option.none<readonly [string, string]>()
  const text = value.slice(equals + 1)
  const quoted = text.length >= 2 && text.startsWith("'") && text.endsWith("'")
  return Option.some([selector, quoted ? text.slice(1, -1) : text] as const)
}

export const parse = Effect.fn('src parse')(function* (args: ReadonlyArray<string>) {
  const flags = new Map<string, string>()
  const steps: Array<ShotStep> = []
  const configs: Array<string> = []
  const switches = new Set<string>()
  const separator = args.indexOf('--')
  const head = separator === -1 ? args : args.slice(0, separator)
  const rest = separator === -1 ? [] : args.slice(separator + 1)
  let command: string | undefined
  for (let index = 0; index < head.length; index++) {
    const arg = head[index] ?? ''
    if (valued.has(arg)) {
      const value = head[++index]
      if (value === undefined) return yield* new UsageError({ message: `${arg} needs a value`, hint: usage })
      if (arg === '--click') steps.push({ kind: 'text', text: value })
      else if (arg === '--press') steps.push({ kind: 'press', key: value })
      else if (arg === '--storage') {
        const split = splitType(value)
        if (Option.isNone(split))
          return yield* new UsageError({
            message: `--storage ${value} is not <key>=<value>`,
            hint: `Pass --storage '<key>=<value>', like --storage 'notrecode.context-column={"open":true,"folded":[],"width":560}': the first = separates the localStorage key from its value. ${usage}`,
          })
        steps.push({ kind: 'storage', key: split.value[0], value: split.value[1] })
      } else if (arg === '--config') configs.push(value)
      else if (arg === '--select') {
        if (value.trim() === '')
          return yield* new UsageError({
            message: '--select needs a CSS selector',
            hint: `Pass the selector as one quoted argument, like --select '#open-settings' or --select '[data-settings-panel]'. ${usage}`,
          })
        steps.push({ kind: 'select', selector: value })
      } else if (arg === '--type') {
        const split = splitType(value)
        if (Option.isNone(split))
          return yield* new UsageError({
            message: `--type ${value} is not <selector>=<text>`,
            hint: `Pass --type '<css>=<text>', like --type '#thread-search=typescript': the first = separates the CSS selector from the text typed into the one visible element it matches, and text that itself holds one is quoted, like --type '#thread-search=\\'a=b\\''. ${usage}`,
          })
        steps.push({ kind: 'type', selector: split.value[0], text: split.value[1] })
      } else if (arg === '--role') {
        const split = splitRole(value)
        if (Option.isNone(split))
          return yield* new UsageError({
            message: `--role ${value} is not <role>:<name>`,
            hint: `Pass --role 'tab:Usage': the part before the colon is the ARIA role, the part after is its exact accessible name. ${usage}`,
          })
        steps.push({ kind: 'role', role: split.value[0], name: split.value[1] })
      } else flags.set(arg, value)
    } else if (switched.has(arg) || arg === '-h') switches.add(arg === '-h' ? '--help' : arg)
    else if (command === undefined && !arg.startsWith('-')) command = arg
    else return yield* new UsageError({ message: `unknown argument ${arg}`, hint: usage })
  }
  const feature = flags.get('--feature')
  if (feature !== undefined && Option.isNone(splitFeature(feature)))
    return yield* new UsageError({
      message: `--feature ${feature} is not <plugin>/<id>`,
      hint: 'Pass --feature <plugin>/<id>, like --feature backlog/board: the part before the slash is its features.json `plugin`, the part after is the feature `id`.',
    })
  const url = flags.get('--url')
  const token = flags.get('--token')
  if (url !== undefined && command !== undefined) {
    if (localOnlyCommands.has(command))
      return yield* new UsageError({
        message: `${command} only applies to a local scratch instance, so it refuses --url`,
        hint: 'Pass --url to `smoke` or `shot` to drive a remote `notre serve`; up, down, doctor, notre and map own the local instance (drop --url for it).',
      })
    if (command !== 'smoke' && command !== 'shot' && command !== 'record')
      return yield* new UsageError({
        message: `${command} has no remote mode, so it refuses --url`,
        hint: 'Pass --url to `smoke`, `shot` or `record`; every other command owns a local scratch instance.',
      })
  }
  if (token !== undefined && url === undefined)
    return yield* new UsageError({
      message: '--token only authenticates a remote installation',
      hint: 'Pass --token secret:ALIAS together with --url <url>; export NOTRECODE_SECRET_ALIAS with a token from the remote server’s server.tokens. A local scratch instance needs no token.',
    })

  return { command, flags, steps, configs, switches, rest } satisfies Parsed
})
