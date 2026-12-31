import type { AccountView } from '@notrecode/ai-accounts/contracts'
import { Effect } from 'effect'
import { type CloudSession, CloudSessionRefused, type cloudStart, type CodeState } from './contracts.ts'
import { accountProblem } from './next-step.ts'
import { codexReadOnly, localWork } from './providers.ts'

type SendPlan = (typeof cloudStart.output.Type)['plan']

const untried = 'Cloud sessions were never tried against the real service from here: this part is an experiment.'
const leaves = ['your message, through the official `codex` command']
const claudeLeaves = ['your message, through the official `claude` command']

const names = { codex: 'Codex', claude: 'Claude Code' } as const

/** The account a session belongs to: the one that was named, or the only one of that provider that is enabled here. */
export const chooseAccount = Effect.fnUntraced(function* (
  accounts: ReadonlyArray<AccountView> | null,
  provider: 'codex' | 'claude',
  named: string | undefined,
) {
  const label = names[provider]
  if (accounts === null)
    return yield* new CloudSessionRefused({
      message: 'The accounts of this installation could not be read.',
      hint: 'Check that the ai-accounts plugin is on: `notre accounts list`.',
    })
  const here = accounts.filter(view => view.account.kind === provider && view.account.host === 'local')
  const ids = here.filter(view => view.account.enabled).map(view => view.account.id)
  const account = named ?? (ids.length === 1 ? ids[0] : undefined)
  if (account === undefined)
    return yield* new CloudSessionRefused(
      ids.length === 0
        ? { message: `No ${label} account is enabled for this machine.`, hint: `Add one with \`notre accounts add --kind ${provider}\`.` }
        : { message: `Several ${label} accounts are enabled: ${ids.join(', ')}.`, hint: 'Name the one that keeps this session with `--account <id>`.' },
    )
  const problem = accountProblem({ account }, here)
  if (problem !== null) return yield* new CloudSessionRefused({ message: `No session is started as ${account}.`, hint: problem })

  return account
})

export const startPlan = (account: string, environment: string, code: CodeState | null, saved: boolean): SendPlan => ({
  account,
  environment,
  leaves: [...leaves, 'the repository and branch lookup to Git origin before a start'],
  warnings: [
    untried,
    codexReadOnly,
    `Repository ${code?.origin?.repository ?? 'unknown'} · branch ${code?.branch ?? 'unknown'} · commit ${code?.commit ?? 'unknown'}`,
    'On confirmation Git checks the live branch on origin. Codex does not report GitHub App access or the actual environment checkout here.',
    saved
      ? 'Access confirmation saved. Remove it in Settings under cloud-sessions.verifiedAccess to ask again.'
      : 'Verify GitHub App access and the published environment once for this repository and account.',
    ...(code === null ? [] : localWork(code)),
  ],
  next: `Nothing was sent. To send it, run it yourself: \`notre cloud start "<message>" --environment ${environment} --account ${account} --path "<absolute clone path>"${saved ? '' : ` --verified-access "${code?.origin?.repository ?? 'owner/repository'}"`} --confirm\`.`,
})

const codexSendPlan = (session: CloudSession): SendPlan => ({
  account: session.account,
  environment: session.environment,
  leaves,
  warnings: [untried, codexReadOnly],
  next: `Nothing was sent. To send it, run it yourself: \`notre cloud send ${session.id} "<message>" --confirm\`.`,
})

/** The plan of one follow-up: what leaves this machine, and the command that sends it. */
export const sendPlan = (session: CloudSession): SendPlan => (session.provider === 'claude' ? claudeSendPlan(session) : codexSendPlan(session))

const claudeSendPlan = (session: CloudSession): SendPlan => ({
  account: session.account,
  environment: session.environment,
  leaves: claudeLeaves,
  warnings: [
    untried,
    'The message is queued with the session. Claude Code does not wait for an answer here, so notre cannot say when it is done or what it did.',
    "The session's page shows what it does with the message: https://claude.ai/code/" + session.remote,
  ],
  next: `Nothing was sent. To send it, run it yourself: \`notre cloud send ${session.id} "<message>" --confirm\`.`,
})
