import { settingKindKey } from './setting-keys.ts'
import { Schema } from 'effect'

/**
 * The servers this installation paired, as one setting holds them. `notre servers add` redeems a `notre serve`'s one-time
 * code for a token and records the entry; `--server <name>` reads it back on every remote call; `web.servers` and
 * `web.open` reach the same entries from the web UI. Name, address and a `secret:ALIAS` reference; never a token value.
 *
 * This lives in a contract package, not in the plugin that owns the setting: the CLI decodes a pairing before any
 * plugin boots, and reaching into `@notrecode/paired-servers/settings` for it would make every remote call pay for that plugin.
 */

/** An http(s) URL, as a string (the contract crosses processes; the route and the CLI carry the text). */
export const WebUrl = Schema.String.check(
  Schema.makeFilter(value => {
    try {
      const url = new URL(value)
      return url.protocol === 'http:' || url.protocol === 'https:' || 'an http(s) URL, like https://worker-a.tail1234.ts.net:3000'
    } catch {
      return 'an http(s) URL, like https://worker-a.tail1234.ts.net:3000'
    }
  }),
)
export type WebUrl = typeof WebUrl.Type

/** A `secret:ALIAS` reference, the only spelling a stored credential may take. */
const ServerToken = Schema.String.check(Schema.isPattern(/^secret:/u, { message: 'a secret:ALIAS reference' })).annotate({ [settingKindKey]: 'secret' })

/** One server this installation can sign into: its name, address and the `secret:ALIAS` its token resolves from. */
export const WebServer = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
  url: WebUrl,
  token: ServerToken,
})
export type WebServer = typeof WebServer.Type

/**
 * How a participant of one server is named on a server it paired: by its id here, marked as another machine's. The mark
 * keeps this server's `agent:default` apart from the agent of that name there, whose own words a turn reads differently.
 */
export class PairedCaller {
  static readonly #mark = '@paired'
  static readonly idOf = (id: string): string => `${id}${PairedCaller.#mark}`
  /** Whether a message's author writes from a paired server: input to the thread, never an answer of its agents. */
  static readonly is = (id: string): boolean => id.endsWith(PairedCaller.#mark)
}

/**
 * The address rules two spellings of one server answer to. A pairing is stored as it was pasted, and compared by these:
 * `--server` and `--url` resolve `HTTP://Box:80/` and `http://box` to one server, while a look-alike host
 * (`box.example.evil.test`) stays another host and never matches.
 */
export class ServerAddress {
  /** An address as this contract reads it: the parsed URL when it is http(s), and nothing for any other value. */
  static readonly of = (value: string): URL | undefined => {
    try {
      const url = new URL(value.trim())

      return url.protocol === 'http:' || url.protocol === 'https:' ? url : undefined
    } catch {
      return undefined
    }
  }

  /**
   * One address, the ways a person writes it: scheme and host lower case, the scheme's default port dropped, no trailing
   * slash — so `HTTP://Box:80/` and `http://box` are one server. A value that is no http(s) URL keeps only its trimmed
   * text, because it names no server either way, and two spellings of it are still the one string.
   */
  static readonly normal = (value: string): string => {
    const trimmed = value.trim().replace(/\/+$/u, '')
    const url = ServerAddress.of(trimmed)
    if (url === undefined) return trimmed

    return `${url.protocol}//${url.host}${url.pathname === '/' ? '' : url.pathname}${url.search}`
  }

  /**
   * Whether two stored addresses name one server: `http://box:7397/` and `http://box:7397` differ only by the slash a
   * person's paste keeps or drops, and `http://BOX:7397` only by the case its keyboard sent. Nothing else is normalised:
   * `https://` is not `http://`, and two pairings onto one server stay two entries, with their own names and their own
   * tokens.
   */
  static readonly same = (left: string, right: string) => ServerAddress.normal(left) === ServerAddress.normal(right)
}

/** The setting `notre servers` writes and `--server` reads: the same entries `web.servers` lists and `web.open` signs into. */
export const serversConfigKey = 'paired-servers.servers'

/** That setting's value: the list, and an absent or null setting is none. */
export const ServerList = Schema.Array(WebServer)

/**
 * The `servers` arm of the paired-servers plugin's own config: what an installation without that plugin loaded can still read
 * to answer for `--server`, and what the setting above is stored as (`plugins.builtin.paired-servers.config.servers`).
 */
export const PairedServers = Schema.Struct({
  servers: Schema.optionalKey(Schema.Array(WebServer).check(Schema.isMaxLength(32))),
})
export type PairedServers = typeof PairedServers.Type
