import { assert, describe, it } from '@effect/vitest'
import { agentMailPlugin, agentsMail, agentsMailWatch, agentsSend, SentMail } from '@notrecode/agent-mail'
import { membersPlugin, orgsCreate } from '@notrecode/members'
import { builtin } from '@notrecode/runtime'
import { withInvocation } from '@notrecode/kernel/invocation'
import { messagesList, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Fiber, FileSystem, Option, Path, Schema, Stream } from 'effect'
import {
  agentsRemoteDescribe,
  agentsShare,
  capabilitiesGrant,
  federatedOperations,
  installationInfo,
  Invitation,
  peersCall,
  peersDiscover,
  ResourceIds,
} from '../src/contracts.ts'
import type { ModelRequest } from '@notrecode/models/contracts'
import { nodeFederationLayer } from '../src/platform.ts'
import { startAgentInstallation } from './agent-installation.ts'
import { as, startInstallation } from './harness.ts'

const NoConfig = Schema.Struct({})

/** The mail id a peer's message named in its prompt: what the agent answers with `agents_send { replyTo }`. */
const mailIdIn = (request: ModelRequest): string => {
  const text = request.messages.flatMap(message => (message.role === 'user' ? [message.content] : [])).join('\n')
  const match = /Message ([0-9a-f][0-9a-f-]{35}) from/iu.exec(text)
  if (match?.[1] === undefined) throw new Error(`no mail id in the prompt: ${text.slice(0, 400)}`)
  return match[1]
}

describe('agent mail across installations', () => {
  it.live(
    "a message to a peer's shared agent: its loop runs on B over A's mailbox thread, the mail is read, and B's answer comes back as a reply",
    () =>
      Effect.gen(function* () {
        const b = yield* startAgentInstallation({ name: 'b', uses: ['agent-mail'], turns: [{ text: ['4, from B'] }] })
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-agent-mail-a-' })
        const a = yield* startInstallation({ databasePath: path.join(directory, 'a.sqlite'), plugins: [agentMailPlugin()] })
        const alice = yield* a.participant('alice')
        const shared = yield* b.kernel.invoke(agentsShare, { agent: 'default', with: alice.id, scope: 'invoke' })
        yield* a.kernel.invoke(peersDiscover, { url: b.url, accept: true }).pipe(as(alice))
        const thread = yield* a.kernel.invoke(threadsCreate, { title: 'ask B' }).pipe(as(alice))

        const sent = yield* a.kernel
          .invoke(agentsSend, { to: shared.resource, body: 'What is 2+2?' })
          .pipe(withInvocation({ participant: alice, scope: { thread: thread.id }, correlationId: 'ask-b' }))
        assert.deepInclude(sent, { toKind: 'remote', to: shared.resource, state: 'delivered' })

        const answered = yield* a.kernel.stream(agentsMailWatch, { id: sent.id }).pipe(
          Stream.filter(mail => mail.state === 'answered'),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
          as(alice),
        )
        assert.isNotNull(answered.readAt, 'the remote turn read it')
        const reply = yield* a.kernel.invoke(agentsMail, { id: answered.answerId ?? '' }).pipe(as(alice))
        assert.deepInclude(reply, {
          from: { id: shared.resource, kind: 'agent' },
          to: `thread:${thread.id}`,
          body: '4, from B',
          replyTo: sent.id,
          depth: 2,
          state: 'delivered',
        })

        const mailbox = yield* a.kernel.invoke(messagesList, { thread: sent.thread ?? '' }).pipe(as(alice))
        assert.deepStrictEqual(
          mailbox.messages.map(message => (message.author.id === shared.agentDid ? 'agent' : message.author.kind)),
          ['automation', 'agent'],
          "the question and B's answer, both in A's mailbox thread",
        )
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    // Two installations (runtime boot, loopback federation server) and one remote agent turn.
    20_000,
  )

  it.live(
    "a shared agent's reply to a peer's message is pushed back to the sender's installation, which records it answered",
    () =>
      Effect.gen(function* () {
        const b = yield* startAgentInstallation({
          name: 'b',
          uses: ['agent-mail'],
          turns: [
            (request: ModelRequest) => ({ toolCalls: [{ name: 'agents_send', params: { replyTo: mailIdIn(request), body: '4, from B' } }] }),
            { text: ['answered as asked'] },
          ],
        })
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-agent-mail-a-' })
        const a = yield* startInstallation({ databasePath: path.join(directory, 'a.sqlite'), plugins: [agentMailPlugin()] })
        const alice = yield* a.participant('alice')
        const shared = yield* b.kernel.invoke(agentsShare, { agent: 'default', with: alice.id, scope: 'invoke' })
        yield* a.kernel.invoke(peersDiscover, { url: b.url, accept: true }).pipe(as(alice))
        const thread = yield* a.kernel.invoke(threadsCreate, { title: 'ask B' }).pipe(as(alice))

        const sent = yield* a.kernel
          .invoke(agentsSend, { to: shared.resource, body: 'What is 2+2?' })
          .pipe(withInvocation({ participant: alice, scope: { thread: thread.id }, correlationId: 'ask-b' }))
        assert.deepInclude(sent, { toKind: 'remote', to: shared.resource, state: 'delivered' })

        const answered = yield* a.kernel.stream(agentsMailWatch, { id: sent.id }).pipe(
          Stream.filter(mail => mail.state === 'answered'),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
          as(alice),
        )
        const reply = yield* a.kernel.invoke(agentsMail, { id: answered.answerId ?? '' }).pipe(as(alice))
        assert.deepInclude(
          reply,
          { body: '4, from B', replyTo: sent.id, depth: 2, state: 'delivered' },
          "the peer agent's reply landed in the sender's installation as the answer to the message it named",
        )
        assert.match(reply.from.id, /^did:key:/u, "the answer comes from the peer agent's own key, not from a synthesized copy")
        assert.strictEqual(reply.thread, sent.thread, 'the answer landed in the mailbox thread the question came from')
        assert.strictEqual(reply.to, `thread:${sent.thread}`, 'addressed to the sender thread it answers')

        const mailbox = yield* a.kernel.invoke(messagesList, { thread: sent.thread ?? '' }).pipe(as(alice))
        const texts = mailbox.messages.flatMap(message => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])))
        assert.lengthOf(texts, 2, 'the mailbox thread got the question and the pushed answer, nothing else')
        assert.include(texts[0], 'What is 2+2?')
        assert.include(texts[1], '4, from B')
        assert.notInclude(texts.join('\n'), 'answered as asked', "the run's last text did not become a second, synthesized answer")
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    // Two installations (runtime boot, loopback federation server) and one remote agent turn with a tool call.
    20_000,
  )

  it.live(
    "a mail a peer sends with agents.send via peer carries a reply address: the answer is pushed back and answers the sender's mail",
    () =>
      Effect.gen(function* () {
        const b = yield* startAgentInstallation({
          name: 'b',
          uses: ['agent-mail'],
          turns: [
            (request: ModelRequest) => ({ toolCalls: [{ name: 'agents_send', params: { replyTo: mailIdIn(request), body: '4, from B' } }] }),
            { text: ['answered as asked'] },
          ],
        })
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-agent-mail-a-' })
        const a = yield* startInstallation({ databasePath: path.join(directory, 'a.sqlite'), plugins: [agentMailPlugin()] })
        const alice = yield* a.participant('alice')
        const shared = yield* b.kernel.invoke(agentsShare, { agent: 'default', with: alice.id, scope: 'invoke' })
        yield* a.kernel.invoke(peersDiscover, { url: b.url, accept: true }).pipe(as(alice))
        const thread = yield* a.kernel.invoke(threadsCreate, { title: 'ask B' }).pipe(as(alice))

        // `via: peer`: the mail travels through a plain peers.call agents.send carrying a reply address, and the peer's
        // loop runs in its own mailbox thread (not over this installation's).
        const sent = yield* a.kernel
          .invoke(agentsSend, { to: shared.resource, body: 'What is 2+2?', via: 'peer' })
          .pipe(withInvocation({ participant: alice, scope: { thread: thread.id }, correlationId: 'ask-b' }))
        assert.deepInclude(sent, { toKind: 'remote', to: shared.resource, state: 'delivered' })
        assert.isNull(sent.reply, "the sender's own mail has no reply address: it is the peer that pushes back to it")

        const answered = yield* a.kernel.stream(agentsMailWatch, { id: sent.id }).pipe(
          Stream.filter(mail => mail.state === 'answered'),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
          as(alice),
        )
        const reply = yield* a.kernel.invoke(agentsMail, { id: answered.answerId ?? '' }).pipe(as(alice))
        assert.deepInclude(
          reply,
          { body: '4, from B', replyTo: sent.id, depth: 2, state: 'delivered' },
          "the peer agent's answer came back over federation and answers the mail that carried the reply address",
        )
        assert.match(reply.from.id, /^did:key:/u, "the answer comes from the peer agent's own key")
        assert.strictEqual(reply.thread, sent.thread, 'it landed in the mailbox thread the question was posted to')

        const mailbox = yield* a.kernel.invoke(messagesList, { thread: sent.thread ?? '' }).pipe(as(alice))
        const texts = mailbox.messages.flatMap(message => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])))
        assert.lengthOf(texts, 2, 'the mailbox thread got the question and the pushed answer, nothing else')
        assert.include(texts[1], '4, from B')
        assert.notInclude(texts.join('\n'), 'answered as asked', "the run's last text did not become a second, synthesized answer")
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    // Two installations (runtime boot, loopback federation server), a capability grant and one remote agent turn.
    20_000,
  )

  it.live(
    'a peer messages an agent shared with it through peers.call agents.send; once B turns membership on, the same send is refused for a non-member',
    () =>
      Effect.gen(function* () {
        // The same built-in id as the runtime's: this profile loads one entry per id, so it takes the members built-in's place.
        const members = builtin({ id: 'members', description: 'Membership.', enabledByDefault: true, config: NoConfig, plugins: () => [membersPlugin] })
        const b = yield* startAgentInstallation({ name: 'b', uses: ['agent-mail'], turns: [{ text: ['noted on B'] }], builtins: [members] })
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-agent-mail-a-' })
        const a = yield* startInstallation({ databasePath: path.join(directory, 'a.sqlite') })
        const alice = yield* a.participant('alice')
        const shared = yield* b.kernel.invoke(agentsShare, { agent: 'default', with: alice.id, scope: 'invoke' })
        yield* a.kernel.invoke(peersDiscover, { url: b.url, accept: true }).pipe(as(alice))

        const send = (body: string) =>
          a.kernel.invoke(peersCall, { resource: shared.resource, operation: 'agents.send', input: { to: shared.resource, body } }).pipe(as(alice))
        const reading = yield* Effect.forkChild(
          b.kernel.stream(agentsMailWatch, {}).pipe(
            Stream.filter(mail => mail.state === 'read'),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
          ),
          { startImmediately: true },
        )
        const sent = Schema.decodeUnknownSync(SentMail)(yield* send('Please look at the flaky test.'))
        assert.deepInclude(sent, { toKind: 'agent', to: 'agent:default', agent: 'default', state: 'delivered' })
        assert.strictEqual(sent.from.id, alice.id)
        const read = yield* Fiber.join(reading)
        assert.strictEqual(read.id, sent.id)
        assert.isNotNull(read.runId, "B's agent turn read the peer's message")

        // Membership on: alice's did is no member of B's organization, so the delivery's thread and turn are refused.
        yield* b.kernel.invoke(orgsCreate, { id: 'team' })
        const refused = yield* Effect.flip(send('Again, please.'))
        assert.include(JSON.stringify(refused), 'MailRefused')
        assert.include(JSON.stringify(refused), 'notAllowed')
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    // Two installations and one agent turn on B.
    20_000,
  )
  it.live(
    'a reply address must grant the thread it names, and its claimed depth is bounded by the receiving installation',
    () =>
      Effect.gen(function* () {
        const b = yield* startAgentInstallation({ name: 'b', uses: ['agent-mail'], turns: [{ text: ['noted'] }] })
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-agent-mail-a-' })
        const a = yield* startInstallation({ databasePath: path.join(directory, 'a.sqlite'), plugins: [agentMailPlugin()] })
        const alice = yield* a.participant('alice')
        const shared = yield* b.kernel.invoke(agentsShare, { agent: 'default', with: alice.id, scope: 'invoke' })
        yield* a.kernel.invoke(peersDiscover, { url: b.url, accept: true }).pipe(as(alice))
        const info = yield* a.kernel.invoke(installationInfo, {}).pipe(as(alice))
        const mailbox = yield* a.kernel.invoke(threadsCreate, { title: 'mailbox' }).pipe(as(alice))
        const other = yield* a.kernel.invoke(threadsCreate, { title: 'other' }).pipe(as(alice))
        const mailboxResource = ResourceIds.of({ owner: info.did, thread: mailbox.id })
        const otherResource = ResourceIds.of({ owner: info.did, thread: other.id })
        const described = yield* a.kernel.invoke(agentsRemoteDescribe, { agent: shared.resource }).pipe(as(alice))
        const grant = (resource: string) =>
          a.kernel.invoke(capabilitiesGrant, { resource, grantee: described.did, operations: [...federatedOperations], ttlMs: 3_600_000 }).pipe(as(alice))
        const encode = Schema.encodeSync(Schema.toCodecJson(Invitation))
        const send = (reply: typeof Schema.Json.Type) =>
          a.kernel
            .invoke(peersCall, { resource: shared.resource, operation: 'agents.send', input: { to: shared.resource, body: 'answer me', reply } })
            .pipe(as(alice))

        // The invitation grants another thread than the one the reply names.
        const wrongThread = yield* Effect.flip(send({ thread: mailboxResource, invitation: encode(yield* grant(otherResource)), mail: 'm', depth: 1 }))
        assert.include(JSON.stringify(wrongThread), 'notAllowed', 'an invitation for another thread does not authorize the answer path')

        // An invitation nobody signed decodes to nothing.
        const forged = yield* Effect.flip(send({ thread: mailboxResource, invitation: { capability: {}, host: {} }, depth: 1 }))
        assert.include(JSON.stringify(forged), 'notAllowed')

        // A real grant, but the conversation claims a depth past this installation's maxDepth (6).
        const deep = yield* Effect.flip(send({ thread: mailboxResource, invitation: encode(yield* grant(mailboxResource)), depth: 7 }))
        assert.include(JSON.stringify(deep), 'MailRefused')
        assert.include(JSON.stringify(deep), 'loop', "the receiver applies its own maxDepth to the peer's claimed depth")
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    // Two installations (runtime boot, loopback federation server) and two capability grants.
    20_000,
  )
})
