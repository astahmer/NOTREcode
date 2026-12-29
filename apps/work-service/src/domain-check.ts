/** Whether the deploy may attach its host name, decided on what Cloudflare said about it. Nothing here asks Cloudflare. */

interface DnsRecord {
  readonly type: string
  readonly content: string
}

/** What a read gave, or that this sign-in may not read it. */
export type Answer<A> = { readonly read: true; readonly value: A } | { readonly read: false }

/** The record a Worker's custom domain makes: an address that leads nowhere, which only Cloudflare can edit. */
const isAttachment = (record: DnsRecord) => record.type === 'AAAA' && record.content === '100::'

export const domainCheck = (input: {
  readonly hostname: string
  /** The name of the Worker this stack deploys. */
  readonly worker: string
  readonly records: Answer<ReadonlyArray<DnsRecord>>
  /** The Worker the host name is attached to now, if any. */
  readonly attachedTo: Answer<string | undefined>
}) => {
  const { hostname, worker, records, attachedTo } = input
  const holder = attachedTo.read ? attachedTo.value : undefined
  if (holder !== undefined && holder !== worker)
    return { _tag: 'Refuse' as const, said: `${hostname} is attached to another Worker (${holder}). Pick another name: a deploy never takes one over.` }
  const other = records.read ? records.value.find(record => !(holder === worker && isAttachment(record))) : undefined
  if (other !== undefined)
    return {
      _tag: 'Refuse' as const,
      said: `${hostname} already has a ${other.type} record of its own (${other.content}). ${
        attachedTo.read
          ? 'Pick another name, or remove that record yourself first: a deploy never replaces one.'
          : 'Whether it belongs to this Worker could not be read: sign in with an account that may read its Workers, then deploy again.'
      }`,
    }
  if (holder === worker) return { _tag: 'Go' as const, said: `${hostname} is attached to this Worker already` }

  return {
    _tag: 'Go' as const,
    said: records.read
      ? `no record of its own for ${hostname}`
      : 'the records could not be read; Cloudflare refuses to attach over an existing one, so the deploy fails there instead',
  }
}
