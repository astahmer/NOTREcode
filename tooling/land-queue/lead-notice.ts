/**
 * The command that tells one `main_check_leads` entry about a red: `thread:<id>` and `agent:<id>` are NOTREcode
 * addresses, anything else is a DSH session.
 */
export class LeadNotice {
  static command(input: { readonly lead: string; readonly principal: string; readonly message: string }): readonly [string, ReadonlyArray<string>] {
    if (/^(?:thread|agent):./u.test(input.lead)) return ['notre', ['agents', 'send', '--remote', '--to', input.lead, '--body', input.message]]

    return ['dshx', ['comm', 'send', '--quiet', '--principal', input.principal, input.lead, input.message]]
  }

  /** The entries of `main_check_leads`. */
  static leads(value: string) {
    return value.split(/\s+/u).filter(word => word !== '')
  }
}
