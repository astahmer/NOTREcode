import type { AccountView } from '@notrecode/ai-accounts/contracts'
import type { CloudSession } from './contracts.ts'

interface NextStep {
  readonly canSend: boolean
  readonly next: string
}

/** Why the account a session is tied to cannot send now; null when nothing known speaks against it. */
export const accountProblem = (session: Pick<CloudSession, 'account'>, accounts: ReadonlyArray<AccountView> | null): string | null => {
  const only = 'This session takes messages from that account only.'
  if (accounts === null) return `Whether ${session.account} is signed in could not be read: check that the ai-accounts plugin is on. ${only}`
  const view = accounts.find(each => each.account.id === session.account)
  if (view === undefined) return `The account ${session.account} is not on this installation any more: add it again with that id. ${only}`
  if (!view.account.enabled) return `The account ${session.account} is disabled: enable it again. ${only}`
  if (view.auth?.state === 'unauthenticated') return `The account ${session.account} is signed out: sign in to it again. ${only}`

  return view.auth === null || view.auth.state === 'unknown'
    ? `Whether ${session.account} is signed in could not be read: \`notre accounts list\` shows it. ${only}`
    : null
}

/** How a person opens the session at its provider. */
const opening = (session: CloudSession): string => {
  if (session.url !== null) return `open ${session.url}`
  if (session.remote === null) return `look for the session in the ${session.provider === 'codex' ? 'Codex' : 'Claude Code'} list of ${session.account}`

  return session.provider === 'codex'
    ? `run \`codex resume ${session.remote} --cloud\` signed in as ${session.account}`
    : `open the session ${session.remote} on claude.ai/code signed in as ${session.account}`
}

const answer = (session: CloudSession, found: string) => `then \`notre cloud check ${session.id} --found ${found}\``

/**
 * How a person brings a Claude Code session here: the teleport runs in a clean checkout of its repository, once the session
 * pushed its branch. Without a folder the session was added with, the repository is not known, so the line says so.
 */
const bringBack = (session: CloudSession): string => {
  const repository = session.origin === null ? 'the same repository' : `${session.origin.host}/${session.origin.repository}`

  return `Bring it here: in a clean checkout of ${repository}, signed in as ${session.account}, run \`claude --teleport ${session.remote}\` once the session pushed its branch.`
}

/** The Claude Code states a message may go out from. Anything else in a Claude record is read by the shared rules below. */
const claudeSends = new Set<CloudSession['state']>(['unfollowed', 'queued', 'failed', 'not-sent'])

/**
 * A Claude Code session is never shown as done: a queued message is what the provider took, and a message may go out again
 * once its account can send. An archived session takes none, so the next step says to start a new one. Null when the
 * shared rules speak.
 */
const claudeNext = (session: CloudSession, accounts: ReadonlyArray<AccountView> | null): NextStep | null => {
  if (!claudeSends.has(session.state)) return null
  if (session.state === 'not-sent' && /archived/iu.test(session.detail ?? ''))
    return { canSend: false, next: 'archived: start a new session on claude.ai/code and add it' }
  const problem = accountProblem(session, accounts)
  if (problem !== null) return { canSend: false, next: problem }

  return {
    canSend: true,
    next: `\`notre cloud send ${session.id} "<message>"\` previews another message. ${bringBack(session)}`,
  }
}

/** The one thing to do next. A doubtful session offers a check and nothing else: sending again could do the work twice. */
export const nextStep = (session: CloudSession, accounts: ReadonlyArray<AccountView> | null): NextStep => {
  const claude = session.provider === 'claude' ? claudeNext(session, accounts) : null
  if (claude !== null) return claude

  switch (session.state) {
    case 'sending':
    case 'running':
      return { canSend: false, next: 'Wait: the turn is followed here.' }
    case 'unsure':
      return {
        canSend: false,
        next: `Check first, the message may have arrived: ${opening(session)}, ${answer(session, '<running|ended|not-there>')}. Nothing is sent again by itself.`,
      }
    case 'unfollowed':
      return { canSend: false, next: `The turn may still be running: ${opening(session)}, ${answer(session, 'ended')} once it is over.` }
    case 'waiting':
      return { canSend: false, next: `It waits for you: ${opening(session)} and answer there, ${answer(session, '<running|ended>')}.` }
    case 'stop-asked':
      return { canSend: false, next: `The stop is not confirmed: ${opening(session)}, ${answer(session, '<running|ended>')}.` }
    case 'queued':
      return { canSend: false, next: `The provider queued the message: nothing here follows it. Open it: ${opening(session)}.` }
    case 'finished':
    case 'failed':
    case 'not-sent': {
      if (session.remote === null) return { canSend: false, next: 'It never reached the provider: start a new one with `notre cloud start`.' }
      const problem = accountProblem(session, accounts)

      return problem === null
        ? { canSend: true, next: `Its last turn is over: \`notre cloud send ${session.id} "<message>"\` shows what another message would do.` }
        : { canSend: false, next: problem }
    }
  }
}
