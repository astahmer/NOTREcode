import type { DurableObjectNamespace, DurableObjectState, Request as WorkerRequest, Response as WorkerResponse } from '@cloudflare/workers-types'
import { longestBackup, protocolHeader, protocolVersion, WorkCommand } from '@notrecode/work-service-contract/contract'
import { Clock, Match, Option, Schema } from 'effect'
import { Secrets } from './secret.ts'
import { Settings } from './settings.ts'
import { makeStore, type Member } from './store.ts'

declare const Response: typeof WorkerResponse

export interface WorkServiceEnv {
  readonly WORK: DurableObjectNamespace
  /** The one workspace this Worker serves. */
  readonly WORKSPACE?: string
  /** Swapped for the first maintainer's token; of no use once somebody has joined, and never when it is a short one. */
  readonly SETUP_CODE?: string
  /** How many items one contributor may hold at once. */
  readonly LIVE_CLAIMS?: string
}

const decodeCommand = Schema.decodeUnknownOption(Schema.fromJsonString(WorkCommand))

const problem = (status: number, message: string, hint: string) => Response.json({ message, hint }, { status })
const signIn = () => problem(401, 'The work service does not know this token.', 'Ask the maintainer for an invitation and join again.')
/** A ceiling: the one answer that says what to do rather than that the caller is unknown. */
const full = (what: 'members' | 'invitations') =>
  what === 'members'
    ? problem(409, 'This workspace holds as many people as it may.', 'Ask the maintainer to remove someone who left, then join again.')
    : problem(409, 'This workspace holds as many open invitations as it may.', 'Use one of the invitations already sent, or wait 7 days for them to end.')
const forMaintainers = new Set<WorkCommand['_tag']>(['Publish', 'PublishDone', 'Invite', 'People', 'Remove', 'Export', 'Restore'])

/** A contributor's commands are ids and numbers; only a maintainer sends the list, or a whole backup. */
const longestCommand = { contributor: 4_000, maintainer: longestBackup }
const longestList = 4_000_000
const requestsPerMinute = 120

/** One workspace. Everything between reading a request and its answer is one synchronous transaction. */
export class WorkServiceObject {
  private readonly storage: DurableObjectState['storage']
  private readonly env: WorkServiceEnv
  private readonly store: ReturnType<typeof makeStore>
  /** Per token, in memory: an object that sleeps forgets it, and one that is asked too often does not sleep. */
  private readonly asked = new Map<string, { readonly minute: number; readonly count: number }>()

  constructor(state: DurableObjectState, env: WorkServiceEnv) {
    this.storage = state.storage
    this.env = env
    this.store = makeStore(state.storage.sql, Secrets.freshId, Settings.liveClaimsOf(env.LIVE_CLAIMS))
  }

  protected now(): number {
    return Clock.Clock.defaultValue().currentTimeMillisUnsafe()
  }

  private tooMany(token: string): boolean {
    const minute = Math.floor(this.now() / 60_000)
    const last = this.asked.get(token)
    if (last?.minute !== minute) for (const [key, entry] of this.asked) if (entry.minute !== minute) this.asked.delete(key)
    const count = last?.minute === minute ? last.count + 1 : 1
    this.asked.set(token, { minute, count })
    return count > requestsPerMinute
  }

  async fetch(request: WorkerRequest): Promise<WorkerResponse> {
    if (request.headers.get(protocolHeader) !== protocolVersion)
      return problem(426, `This work service speaks protocol ${protocolVersion}, your tool another one.`, 'Update your tool, then try again.')
    const url = new URL(request.url)
    const bearer = request.headers.get('authorization')?.replace(/^Bearer /u, '') ?? ''
    const token = bearer === '' ? undefined : await Secrets.hashOf(bearer)
    const member = token === undefined ? undefined : this.store.memberOf(token)
    if (token !== undefined && member !== undefined && this.tooMany(token))
      return problem(429, 'Too many requests from this computer.', 'Wait a minute, then try again.')

    if (url.pathname === '/list' && request.method === 'GET') {
      if (member === undefined) return signIn()
      return Response.json(url.searchParams.get('since') === this.store.tag() ? { _tag: 'Unchanged' } : this.store.list(this.now()))
    }
    if (url.pathname !== '/command' || request.method !== 'POST') return problem(404, 'No such action.', 'Update your tool, then try again.')

    const longest = longestCommand[member?.role ?? 'contributor']
    // The declared length first, so a stranger's large body is not read at all.
    const tooLong = () => problem(413, 'The request is too long.', 'Send fewer or shorter items.')
    if (Number(request.headers.get('content-length') ?? Number.POSITIVE_INFINITY) > longest) return tooLong()
    const body = await request.text()
    if (body.length > longest) return tooLong()
    const command = decodeCommand(body)
    if (Option.isNone(command))
      return member === undefined ? signIn() : problem(400, 'The work service does not understand this request.', 'Update your tool, then try again.')

    if (command.value._tag !== 'Restore' && body.length > longestList) return tooLong()

    return this.answer(command.value, token)
  }

  private async answer(command: WorkCommand, token: string | undefined): Promise<WorkerResponse> {
    if (command._tag === 'Join') {
      const invitation = await Secrets.hashOf(command.invitation)
      const setup = Settings.isSetupCode(this.env.SETUP_CODE) ? await Secrets.hashOf(this.env.SETUP_CODE) : undefined
      const fresh = { ...(await Secrets.fresh('work-token')), member: Secrets.freshId() }
      const joined = this.storage.transactionSync(() => this.store.join({ hash: invitation, setup }, fresh, this.now()))
      if (joined === undefined) return problem(401, 'This invitation was used or has ended.', 'Ask the maintainer for a new one.')

      return joined._tag === 'Full' ? full(joined.what) : Response.json(joined)
    }
    const invitation = command._tag === 'Invite' || command._tag === 'AddComputer' ? await Secrets.fresh('work-invitation') : { secret: '', hash: '' }

    return this.storage.transactionSync(() => {
      // Asked again here: the person may have been removed while the body was read.
      const member = token === undefined ? undefined : this.store.memberOf(token)
      if (token === undefined || member === undefined) return signIn()
      if (forMaintainers.has(command._tag) && member.role !== 'maintainer')
        return problem(403, 'Only a maintainer can do this.', 'Ask the maintainer of this list.')
      const answered = this.run(command, { member, token }, invitation)

      return answered._tag === 'Full' ? full(answered.what) : Response.json(answered)
    })
  }

  private run(
    command: Exclude<WorkCommand, { readonly _tag: 'Join' }>,
    { member, token }: { readonly member: Member; readonly token: string },
    invitation: { readonly secret: string; readonly hash: string },
  ) {
    const now = this.now()

    return Match.valueTags(command, {
      Publish: publish => this.store.publish(publish),
      PublishDone: done => this.store.publishDone(done),
      Take: take => this.store.take(member, take, now),
      Extend: extend => this.store.extend(member, extend, now),
      HandIn: handIn => this.store.handIn(member, handIn, now),
      GiveBack: giveBack => this.store.giveBack(member, giveBack, now),
      Invite: invite => this.store.invite(member, invite, invitation, now),
      AddComputer: () => this.store.addComputer(member, invitation, now),
      EndOtherComputers: () => this.store.endOtherComputers(member, token),
      People: () => this.store.people(),
      Remove: remove => this.store.remove(remove, now),
      Export: () => this.store.exported(this.env.WORKSPACE ?? ''),
      Restore: restore => this.store.restore(member, restore, { workspace: this.env.WORKSPACE ?? '', epoch: Secrets.freshId() }, now),
    })
  }
}
