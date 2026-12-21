const prefix = 'server:'

/**
 * `server:<name>/<id>`: a thread (or run) a paired server holds, as this server lists and routes it. The name is the
 * pairing's own (`paired-servers.servers`), so the id reads as where the thread lives and never collides with a local id.
 */
export class ServerThreadIds {
  static readonly prefix = prefix

  static readonly of = (server: string, id: string): string => `${prefix}${server}/${id}`

  static readonly parse = (value: string): { readonly server: string; readonly id: string } | undefined => {
    if (!value.startsWith(prefix)) return undefined
    const slash = value.indexOf('/', prefix.length)
    if (slash <= prefix.length || slash === value.length - 1) return undefined
    return { server: value.slice(prefix.length, slash), id: value.slice(slash + 1) }
  }
}
