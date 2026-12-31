import type { AnyOperation } from '@notrecode/kernel/operation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { AskedAddress } from '@notrecode/runtime-contracts/asked-address'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { StartedKind } from '@notrecode/runtime-contracts/started-kind'
import { Effect, Option, Predicate, Schema } from 'effect'
import { GuardedCall, workspaceChangeIds } from './contracts.ts'

/**
 * The changing tools of the built-in plugins that no approval rule asks about, by why. Every other changing tool says what
 * it asks as (`asksAs`, `changesFiles`), or is asked about in general words, another author's included. A test keeps the
 * list complete. `mcp.servers.add` and `mcp.servers.enable` are not here: they ask by their own rule on top of this one
 * (`judgeServerAdds`, `judgeServerEnable`), so an agent's new server or enable is judged there, never waved through.
 */
export const unasked = {
  'it refuses an agent by itself, so only a person does it': [
    'accounts.guardHook.revoke',
    'accounts.guardHook.trust',
    'accounts.provision.approve',
    'budgets.override',
    'budgets.remove',
    'budgets.resume',
    'cloud.send',
    'cloud.start',
    'compositions.reject',
    'devices.trust',
    'disk.reclaim',
    'envelopes.create',
    'envelopes.revoke',
    'fork.sync',
    'machine.endSurplus',
    'machine.kill',
    'leftovers.abandon',
    'leftovers.land',
    'leftovers.openSaved',
    'leftovers.keepCopy',
    'mcp.servers.signIn',
    'mcp.servers.signInComplete',
    'mcp.servers.signOut',
    'onboarding.run',
    'plans.approve',
    'policies.remove',
    'policies.save',
    'prSteward.merge',
    'reviews.accept',
    'reviews.comment',
    'reviews.reject',
    'reviews.requestChanges',
    'secrets.grants.approve',
    'terminal.close',
    'terminal.input',
    'terminal.open',
    'terminal.resize',
    'terminal.run',
    'threads.approvals.set',
    'threads.keepPrivate',
    'toolchain.update',
    'vcs.pullRequest.merge',
    'vcs.source.trust',
    'web.denyAccess',
    'web.extend',
    'web.passkeyRemove',
    'web.pinRemove',
    'web.revoke',
  ],
  'it asks a person by a rule of its own': [
    // A change of an installed plugin quotes the person's words and names the plugin on the card, so its guard asks.
    'plugins.edit.apply',
    'accounts.models.allow',
    'agentPresets.set',
    'approvedCommand.restart',
    'budgets.set',
    'chrome.back',
    'chrome.choose',
    'chrome.click',
    'chrome.fill',
    'chrome.handOver',
    'chrome.open',
    'chrome.press',
    'chrome.scroll',
    'chrome.stop',
    'compositions.propose',
    'compositions.rollback',
    'codexResets.saved',
    'operations.configure',
    'portals.close',
    'portals.extend',
    'portals.publish',
    'portals.ticket',
    'portals.unpublish',
    'secrets.grants.propose',
    'secrets.request',
  ],
  'what it starts, runs or passes on asks for itself': [
    'agent.delegate',
    'agent.external.sessions.wake',
    'backlog.dispatchOrder',
    'backlog.start',
    'backlog.startSelection',
    'bestof.start',
    'code.applyAction',
    'code.rename',
    'delegation.fill',
    'delegation.resolve',
    'improve.apply',
    'page.call',
    'plans.resume',
    'plans.start',
    'projectScripts.run',
    'projectScripts.stop',
    'runs.fork',
    'runs.resume',
    'runs.retry',
    'runs.start',
    'skillbench.draft',
    'skillbench.run',
    'swarm.start',
    'tasks.verify',
    'tools.call',
    'triggers.create',
    'triggers.disable',
    'triggers.enable',
    'triggers.runNow',
    'triggers.remove',
    'triggers.update',
    'tui.call',
    'wake.me',
    'workflows.run',
    'workspaces.startThread',
  ],
  'it only ends, narrows or takes back something': [
    'accounts.disable',
    'accounts.provision.revoke',
    'agent.stopBackgroundCommand',
    'bestof.cancel',
    'capabilities.revoke',
    'chatBridge.channels.remove',
    'chatBridge.pause',
    'chatBridge.unbind',
    'clients.disconnect',
    'clients.revoke',
    'cloud.stop',
    'devices.revoke',
    'devices.self',
    'discovery.revoke',
    'drop.revoke',
    'harness.grantRevoke',
    'harness.peerRemove',
    'invites.deny',
    'invites.removeGuest',
    'invites.reset',
    'invites.revoke',
    'keepAwake.release',
    'mcp.approvals.revoke',
    'members.remove',
    'multiplayer.revoke',
    'multiplayer.revokeAll',
    'orgs.roles.remove',
    'orgs.rules.remove',
    'plans.cancel',
    'plans.pause',
    'plans.reject',
    'pools.leave',
    'pools.release',
    'pools.withdraw',
    'runs.stop',
    'runs.pause',
    'runs.reject',
    'secrets.grants.revoke',
    'secrets.stop',
    'shareLinks.revoke',
    'shares.revoke',
    'sharing.stop',
    'tailscale.serve.stop',
    'team.remove',
    'tunnel.stop',
  ],
  'it works in a thread, its turns, notes, plans and work items, under the right on them': [
    'agent.interrupt',
    'agent.mode',
    'agent.queue.add',
    'agent.queue.move',
    'agent.queue.pause',
    'agent.queue.remove',
    'agent.queue.resume',
    'agent.queue.send',
    'agent.queue.sendAll',
    'agent.queue.transfer',
    'agent.steer.deliver',
    'agent.threadRoute',
    'agent.timeLimit',
    'annotations.add',
    'annotations.discuss',
    'annotations.remove',
    'annotations.reveal',
    'annotations.send',
    'annotations.update',
    'artifacts.copyNamed',
    'artifacts.deliver',
    'artifacts.put',
    'artifacts.release',
    'backlog.capture',
    'backlog.claim',
    'backlog.comment',
    'backlog.create',
    'backlog.import',
    'backlog.move',
    'backlog.reconcile',
    'backlog.release',
    'backlog.remove',
    'backlog.reorder',
    'backlog.restore',
    'backlog.split',
    'backlog.triage',
    'backlog.update',
    'browser.click',
    'browser.close',
    'browser.fill',
    'browser.history',
    'browser.navigate',
    'browser.tab',
    'browser.viewport',
    'checkpoints.create',
    'comments.add',
    'comments.edit',
    'comments.resolve',
    'context.compact',
    // A card of suggested tasks is one message in the thread: it starts nothing, and a person starts each task.
    'delegation.suggestTasks',
    'drafts.append',
    'drafts.claim',
    'drafts.create',
    'drafts.cursor',
    'drafts.open',
    'drafts.remove',
    'drafts.snapshot',
    'drafts.update',
    'goals.block',
    'goals.complete',
    'goals.create',
    'goals.extend',
    'goals.pause',
    'goals.resume',
    'goals.update',
    'guards.compile',
    'guards.create',
    'guards.revise',
    'improve.dismiss',
    'improve.record',
    'improve.retro',
    'improve.review',
    'improve.verdict',
    'landing.claim',
    'landing.drop',
    'landing.pushTurn',
    'landing.renew',
    'landing.reorder',
    'landing.settle',
    'leftovers.declare',
    'leftovers.undeclare',
    'memory.apply',
    'memory.archive',
    'memory.clean',
    'memory.dismiss',
    'memory.distill',
    'memory.import',
    'memory.note',
    'memory.pin',
    'memory.propose',
    'memory.purify',
    'memory.reconcile',
    'memory.unarchive',
    'models.route.set',
    'plans.extend',
    // A plugin suggestion card is one message in the thread: it installs nothing, and a person installs from it.
    'plugins.suggest',
    'prSteward.check',
    'prSteward.stop',
    'processes.resize',
    'projects.add',
    'projects.archive',
    'projects.move',
    'projects.pin',
    'projects.remove',
    'projects.setImage',
    'questions.answer',
    'questions.answerMany',
    'questions.answerSubagent',
    'questions.ask',
    'questions.escalate',
    'questions.link',
    'questions.mark',
    'questions.markMockup',
    'questions.proposeAnswer',
    'questions.replacePicture',
    'questions.sendMockup',
    'questions.sendReview',
    'questions.unlink',
    'questions.withdraw',
    'references.attach',
    'references.detach',
    'references.remove',
    'references.save',
    'reviews.markViewed',
    'reviews.submit',
    'runs.archiveSteps',
    'runs.compactDatabase',
    'runs.reclaimSpace',
    'runs.signal',
    'runs.skip',
    'runs.storeLists',
    'sharedPanels.change',
    'sharedPanels.undo',
    'spaces.create',
    'spaces.link',
    'spaces.media.put',
    'spaces.page.append',
    'spaces.page.create',
    'spaces.page.move',
    'spaces.page.patch',
    'spaces.page.rename',
    'spaces.page.restore',
    'spaces.page.write',
    'spaces.pin',
    'spaces.unpin',
    'tasks.cancel',
    'tasks.claim',
    'tasks.contribute',
    'tasks.publish',
    'team.comment',
    'threads.archive',
    'threads.archiveMessages',
    'threads.create',
    'threads.folders.create',
    'threads.folders.move',
    'threads.folders.place',
    'threads.folders.rename',
    'threads.fork',
    'threads.generateTitle',
    'threads.handoff',
    'threads.import',
    'threads.mark',
    'threads.markAllRead',
    'threads.mute',
    'threads.rename',
    'threads.request',
    'threads.see',
    'threads.setProject',
    'threads.side.ask',
    'threads.side.open',
    'threads.side.promote',
    'threads.unarchive',
    'threads.unshare',
    'threads.unsubscribe',
    'todos.write',
    'usage.archive',
    'usage.correct',
    'usage.import',
    'usage.putBack',
    'usage.restore',
    'vcs.fetch',
    'vcs.pullRequest.refs',
    'vcs.snapshot',
    'vcs.snapshot.release',
    'whiteboard.create',
    'whiteboard.draw',
    'whiteboard.remove',
    'whiteboard.restore',
    'whiteboard.update',
    'workspaces.create',
    'workspaces.snapshot',
    'workspaces.startDefault',
    'workstream.asks.built',
    'workstream.asks.capture',
    'workstream.asks.close',
    'workstream.asks.decide',
    'workstream.asks.export',
    'workstream.asks.merge',
    'workstream.asks.subject',
    'workstream.items.move',
    'workstream.link',
    'workstream.restore',
    'workstream.start',
    'workstream.sync',
    'workstream.unlink',
  ],
  'it sets how one person sees or hears of things here': [
    'animations.save',
    'artifacts.reveal',
    'clients.rename',
    'docklayout.presets.apply',
    'docklayout.presets.remove',
    'docklayout.presets.save',
    'docklayout.reset',
    'docklayout.set',
    'fs.reveal',
    'health.dismiss',
    'machine.open',
    'inbox.act',
    'inbox.archive',
    'inbox.markAllRead',
    'inbox.markRead',
    'inbox.markSeen',
    'inbox.markUnread',
    'inbox.snooze',
    'inbox.unarchive',
    'inspect.hide',
    'members.accept',
    'members.request',
    'members.uninvite',
    'members.withdraw',
    'notifications.mute',
    'notifications.send',
    'notifications.sendTest',
    'notifications.setPreference',
    'notifications.setQuietHours',
    'notifications.unmute',
    'notreui.saved.remove',
    'notreui.saved.save',
    'onboarding.explainRepo',
    'onboarding.place',
    'onboarding.skip',
    'participants.nickname',
    'participants.set',
    'participants.setFor',
    'plugins.whatsNewAck',
    'pools.join',
    'presence.leave',
    'presence.room.join',
    'presence.room.leave',
    'presence.setStatus',
    'presence.setVisibility',
    'presence.watch',
    'prompts.remove',
    'prompts.save',
    'sessions.enable',
    'sessions.import',
    'sessions.importRecent',
    'sessions.index',
    'shareLinks.summarize',
    'team.create',
    'team.demote',
    'team.leave',
    'team.pick',
    'team.sync',
    'viewer.goto',
    'viewer.open',
  ],
  'it keeps, arranges or reads again what this installation already has or was offered': [
    'accounts.clearRefusal',
    'accounts.enable',
    'accounts.signIn',
    'accounts.modelSettings.update',
    'accounts.move',
    'accounts.provision.plan',
    'accounts.provision.send',
    'accounts.useForThread',
    'advisor.ask',
    'capabilities.accept',
    'chatBridge.catchUp',
    'chatBridge.links.plan',
    'chatBridge.links.verdict',
    'chatBridge.resume',
    'chatBridge.route',
    'discovery.search',
    'disk.scan',
    'drop.accept',
    'drop.decline',
    'drop.keys.register',
    'drop.open',
    'events.publish',
    'fork.fetch',
    'hosting.import',
    'installation.backup',
    'installation.fetchUpdates',
    'installation.recentBackup',
    'integrations.cancel',
    'integrations.dismiss',
    'integrations.move',
    'models.catalog.refresh',
    'peers.discover',
    // It writes a draft folder and changes nothing that runs: only `plugins.edit.apply` asks a person.
    'plugins.edit.start',
    'pools.create',
    'pools.lease',
    'processes.prepare',
    'watchtower.scan',
  ],
} as const satisfies Readonly<Record<string, ReadonlyArray<string>>>

const settled: ReadonlySet<string> = new Set([...Object.values(unasked).flat(), ...workspaceChangeIds])

const readsAsServer = withInvocation({ participant: { id: 'approvals', kind: 'service' }, scope: {}, correlationId: 'undeclared-tools' })

/** A changing tool that says nothing about what it asks as, which both approval rules ask about in general words. */
export class UndeclaredTools {
  /** Whether an operation may be one. Only a running kernel says which operations are tools (`reader`). */
  static readonly possible = ({ id, kind, asksAs, changesFiles, personOnly }: AnyOperation): boolean =>
    kind === 'mutation' && asksAs === undefined && changesFiles === undefined && personOnly === undefined && !settled.has(id)

  /**
   * Answers whether an operation is offered as a tool that changes something. The tools are read once per generation of
   * plugins; when they cannot be read, the call counts as one, so it asks.
   */
  static reader(): (operation: string) => Effect.Effect<boolean, never, Kernel> {
    let known: { readonly generation: number; readonly changing: ReadonlySet<string> } | undefined

    return operation =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const { id: generation } = yield* kernel.generation
        if (known?.generation !== generation) {
          const marks = yield* kernel.invoke(toolsExposed, {}).pipe(readsAsServer)
          known = { generation, changing: new Set(marks.flatMap(mark => (mark._tag === 'Tool' && mark.readOnly !== true ? [mark.operation] : []))) }
        }

        return known.changing.has(operation)
      }).pipe(
        // An installation without a tool list offers nothing as a tool.
        Effect.catchTag('ResolutionError', () => Effect.succeed(false)),
        Effect.orElseSucceed(() => true),
      )
  }
}

const decodeRun = Schema.decodeUnknownEffect(
  Schema.Struct({
    runId: Schema.String,
    kind: Schema.String,
    threadId: Schema.NullOr(Schema.String),
    parentRunId: Schema.optionalKey(Schema.String),
    input: Schema.Json,
  }),
)

const decodeKinds = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ kind: Schema.String, startOperation: Schema.optionalKey(Schema.NullOr(Schema.String)) })),
)

/**
 * A run an agent starts itself (`runs.start`), and one it forks, resumes or retries that neither its own turn started nor
 * its own thread holds: it asks where the operation its kind names as the one that starts it (`startOperation`) asks an
 * agent, whatever that one is given; where that one asks only for another installation, by the thread the run works in.
 * Both approval rules read it.
 */
export class StartedRun {
  static readonly #continues: ReadonlySet<string> = new Set(['runs.fork', 'runs.resume', 'runs.retry'])

  static readonly names = ({ id }: AnyOperation): boolean => id === 'runs.start' || StartedRun.#continues.has(id)

  /** What a call starts: the run it describes, or the one it names; none for one of the caller's own turn or thread, and for one nobody knows. */
  static readonly #runOf = ({ id }: AnyOperation, given: Parameters<typeof GuardedCall.asksAs>[1]) =>
    Effect.gen(function* () {
      if (!StartedRun.#continues.has(id)) return given
      const kernel = yield* Kernel
      const run = yield* kernel.invokeEncoded('runs.get', { runId: Schema.encodeUnknownSync(Schema.String)(given['runId']) }).pipe(
        readsAsServer,
        Effect.flatMap(decodeRun),
        Effect.catchTag('OperationFailed', failed => (Predicate.isTagged(failed.error, 'RunNotFound') ? Effect.succeed(undefined) : Effect.fail(failed))),
      )
      if (run === undefined) return undefined
      const { correlationId, scope } = yield* CurrentInvocation
      const own = run.runId === correlationId || run.parentRunId === correlationId || (scope.thread !== undefined && run.threadId === scope.thread)

      return own ? undefined : { kind: run.kind, threadId: run.threadId, input: run.input }
    })

  /**
   * What starting the run does, as the end of a sentence; none where nobody is asked: a kind that says any caller may
   * start it, one whose operation asks nobody, one nobody registered, and a start that operation makes itself.
   */
  static reader(): (operation: AnyOperation, given: Parameters<typeof GuardedCall.asksAs>[1]) => Effect.Effect<string | undefined, never, Kernel> {
    const isChangingTool = UndeclaredTools.reader()

    return (called, call) => {
      const starts = called.id === 'runs.resume' || called.id === 'runs.retry' ? 'goes on with a run that' : 'starts a run that'

      return Effect.gen(function* () {
        const kernel = yield* Kernel
        const given = yield* StartedRun.#runOf(called, call)
        if (given === undefined) return undefined
        const kinds = yield* kernel.invokeEncoded('runs.kinds', {}).pipe(readsAsServer, Effect.flatMap(decodeKinds))
        const named = kinds.find(({ kind }) => kind === given['kind'])
        if (named === undefined || named.startOperation === null) return undefined
        if (named.startOperation === undefined) return `${starts} changes something`
        if (named.startOperation === (yield* StartedKind.current)) return undefined
        const operation = yield* kernel.operation(named.startOperation)
        const { asksAs, changesFiles, id } = operation
        if (
          asksAs !== undefined &&
          !Predicate.isString(asksAs) &&
          'elsewhere' in asksAs &&
          !(yield* StartedRun.#worksElsewhere(operation, asksAs.elsewhere, given))
        )
          return undefined
        if (asksAs !== undefined) return `${starts} ${Predicate.isString(asksAs) ? asksAs : asksAs.does}`
        const asks = changesFiles !== undefined || workspaceChangeIds.includes(id) || (UndeclaredTools.possible(operation) && (yield* isChangingTool(id)))

        return asks ? `${starts} changes something` : undefined
        // What cannot be read asks.
      }).pipe(Effect.orElseSucceed(() => `${starts} changes something`))
    }
  }

  /** Whether the run works in another installation: by the thread it is started on, the one its input names in `field`, or its agent. */
  static readonly #worksElsewhere = (operation: AnyOperation, field: string, given: Parameters<typeof GuardedCall.asksAs>[1]) =>
    Effect.gen(function* () {
      const input = Option.getOrElse(GuardedCall.fields(given['input']), (): typeof given => ({}))
      const threads = [given['threadId'], input[field]]
      const asks = yield* Effect.forEach([...threads, input['agent']], (address, index) =>
        Effect.gen(function* () {
          const owner = GuardedCall.ownerNamed(operation, { [field]: address })
          // The operation that starts the kind asked about its agent along with its thread.
          const thread = index < threads.length ? address : threads[0]
          if (owner === undefined || (Predicate.isString(thread) && (yield* AskedAddress.covers('runs.start', thread)))) return false

          return !(yield* OwnAddress.isOurs(owner))
        }),
      )

      return asks.includes(true)
    })
}

const decodeInstallation = Schema.decodeUnknownEffect(Schema.Struct({ did: Schema.String }))

/** A call that goes on writing where its address names afterwards: it asks from that very thread too, and a call that leaves the field out means the calling thread. */
export class StandingCall {
  static readonly names = (operation: AnyOperation): boolean => {
    const { asksAs } = operation

    return asksAs !== undefined && !Predicate.isString(asksAs) && 'elsewhere' in asksAs && asksAs.standing === true
  }

  /** The call as given, with the address field a standing call leaves out set to the calling thread. */
  static readonly filled = (
    operation: AnyOperation,
    given: Parameters<typeof GuardedCall.ownerNamed>[1],
  ): Effect.Effect<Parameters<typeof GuardedCall.ownerNamed>[1], never> =>
    Effect.gen(function* () {
      const { asksAs } = operation
      if (asksAs === undefined || Predicate.isString(asksAs) || !('elsewhere' in asksAs) || asksAs.standing !== true) return given
      if (given[asksAs.elsewhere] !== undefined) return given
      const thread = (yield* CurrentInvocation).scope.thread

      return thread === undefined ? given : { ...given, [asksAs.elsewhere]: thread }
    })
}

/** Whether the address a call names asks nobody: this installation's own, which is how a peer names an agent here, or one settled already. */
export class OwnAddress {
  /** `false` for a call that names no address, and where this installation can not say who it is, so the call asks. */
  static readonly namedBy = (operation: AnyOperation, given: Parameters<typeof GuardedCall.ownerNamed>[1]): Effect.Effect<boolean, never, Kernel> =>
    Effect.gen(function* () {
      const owners = GuardedCall.ownersNamed(operation, given)
      if (owners.length === 0) return false
      const thread = GuardedCall.threadNamed(operation, given)
      if (thread !== undefined) {
        if (yield* AskedAddress.covers(operation.id, thread)) return true
        // A turn that works in the thread of another installation writes there anyway: its text needs no question.
        // A standing call writes there again after this one, so the turn's own thread asks too.
        if (!StandingCall.names(operation) && thread === (yield* CurrentInvocation).scope.thread && GuardedCall.onlySays(given)) return true
      }

      return (yield* Effect.forEach(owners, OwnAddress.isOurs)).every(Boolean)
    })

  /** Whether an address's key is this installation's. */
  static readonly isOurs = (owner: string): Effect.Effect<boolean, never, Kernel> =>
    Effect.flatMap(Kernel, kernel => kernel.invokeEncoded('federation.installation.info', {})).pipe(
      readsAsServer,
      Effect.flatMap(decodeInstallation),
      Effect.map(({ did }) => did === `did:key:${owner}`),
      Effect.orElseSucceed(() => false),
    )
}

const decodeRunThread = Schema.decodeUnknownEffect(Schema.Struct({ threadId: Schema.NullOr(Schema.String) }))

/** A run named by its id alone: the thread it works in may be another installation's, which only its row says. */
export class ThreadOfRun {
  static readonly names = ({ asksAs }: AnyOperation): boolean =>
    asksAs !== undefined && !Predicate.isString(asksAs) && 'elsewhere' in asksAs && asksAs.elsewhere === 'runId'

  /** Stands for the thread of a run that could not be read: no installation has this key, so the call asks. */
  static readonly #unread = 'notre://unknown/thread/unknown'

  /** What the call was given, with the `thread` of its run where the id does not say it. A person's call is not looked up. */
  static readonly added = (operation: AnyOperation, given: Parameters<typeof GuardedCall.ownerNamed>[1]): Effect.Effect<typeof given, never, Kernel> =>
    Effect.gen(function* () {
      if (!ThreadOfRun.names(operation) || GuardedCall.ownerNamed(operation, given) !== undefined) return given
      if ((yield* CurrentInvocation).participant.kind === 'human') return given
      const kernel = yield* Kernel
      const { threadId } = yield* kernel.invokeEncoded('runs.get', { runId: Schema.encodeUnknownSync(Schema.String)(given['runId']) }).pipe(
        readsAsServer,
        Effect.flatMap(decodeRunThread),
        // A run nobody knows writes nowhere: the operation says so itself. One that can not be read may be anywhere.
        Effect.catch(failed =>
          Effect.succeed({
            threadId: Predicate.isTagged(failed, 'OperationFailed') && Predicate.isTagged(failed.error, 'RunNotFound') ? null : ThreadOfRun.#unread,
          }),
        ),
      )

      return threadId === null ? given : { ...given, thread: threadId }
    })
}
