import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import {
  callerAt,
  composerValue,
  desktop,
  fill,
  phone,
  platform,
  press,
  seeAttached,
  seeGone,
  seeText,
  seeVisible,
  servedBundle,
  servedSession,
  shootInto,
  spawnNode,
  stopSupervisorOnClose,
  type Viewport,
  watchesCalls,
} from '@notrecode/web-testing'
import { Clock, Console, DateTime, Effect, FileSystem, Path, Schedule, Schema, Stream } from 'effect'

/**
 * Runs on, end to end: a person picks a machine of the fleet in a new thread, NOTREcode starts there over the connection
 * that machine opened, and the message they wrote runs there. Two scratch installations and a real `notre worker join`
 * per screen; no SSH, no account and no key: the threads' model is scripted.
 */

const text = 'Check the release notes'
const decodeRuns = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Schema.Struct({ runId: Schema.String, state: Schema.String }))))
const decodeHosts = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ hosts: Schema.Array(Schema.Struct({ id: Schema.String, connected: Schema.Boolean })) })),
)
const decodeEnrolled = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ url: Schema.String, token: Schema.String })))
const decodeQuestions = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Schema.Struct({ id: Schema.String }))))
const decodeMode = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ mode: Schema.String })))

const writes = (path: string) => ({ match: text, toolCalls: [{ name: 'fs_write', params: { path, content: 'Checked.\n' } }] })
const says = (words: string) => ({ match: text, text: [words] })

/** What the other machine's model does, turn by turn: each decision a person makes there is one turn. */
const script = JSON.stringify([
  writes('first.txt'),
  says('The first file is written.'),
  {
    match: text,
    toolCalls: [{ name: 'questions_ask', params: { questions: [{ question: 'Publish them now?', options: [{ label: 'Yes' }, { label: 'No' }] }] } }],
  },
  says('Published, as you said.'),
  writes('refused.txt'),
  says('Then I leave that file out.'),
  writes('second.txt'),
  writes('third.txt'),
  says('Written without asking.'),
  says('1. Tag the release.'),
  says('The release is tagged.'),
])

const clickOn = (page: Page, selector: string) => seeVisible(page, selector).pipe(Effect.andThen(Effect.promise(() => page.locator(selector).first().click())))

const until = <A, E, R>(step: string, read: Effect.Effect<A, E, R>, done: (value: A) => boolean) =>
  read.pipe(
    Effect.repeat({ until: done, schedule: Schedule.spaced('100 millis') }),
    Effect.timeoutOrElse({ duration: '45 seconds', orElse: () => Effect.die(new Error(`${step} never came`)) }),
  )

/** What every open page shows when a step fails: the next look needs no second run. */
const showingPages = <A, E, R>(session: Session, steps: Effect.Effect<A, E, R>) =>
  steps.pipe(
    Effect.tapCause(() =>
      Effect.forEach(session.pages(), page =>
        Effect.tryPromise(() => page.locator('body').innerText({ timeout: 2_000 })).pipe(
          Effect.flatMap(words => Console.log(`PAGE ${page.url().replace(/#.*$/u, '')}\n${words.slice(0, 3_000)}`)),
          Effect.ignore,
        ),
      ),
    ),
  )

type Session = Effect.Success<ReturnType<typeof servedSession>>

const working = JSON.stringify({
  trust: { default: 'trusted' },
  approvals: { mode: 'ask' },
  plugins: {
    builtin: {
      fleet: { enabled: true, config: {} },
      'agent-loop': { config: { agents: [{ id: 'default', model: 'scripted/default', tools: ['fs.write', 'questions.ask'] }] } },
    },
  },
})

/** A scratch machine that joined the fleet: `notre worker join` on a home of its own, whose NOTREcode cannot start until `repair`. */
const joinMachine = Effect.fn('scratch machine join')(function* (session: Session, id: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: `notrecode-machine-${id}-` })
  const home = path.join(root, 'home')
  const workerHome = path.join(root, 'worker')
  for (const directory of [home, workerHome]) yield* fs.makeDirectory(directory, { recursive: true })
  const config = path.join(home, 'config.json')
  yield* fs.writeFileString(config, working)
  const turns = path.join(root, 'turns.json')
  yield* fs.writeFileString(turns, script)
  const { url, token } = yield* Effect.flatMap(session.call('owner', 'fleet.enroll', { workerId: id }), decodeEnrolled)
  // The worker's supervisor holds the NOTREcode a pick started, so it goes first, once the worker itself is gone.
  for (const holder of [home, workerHome]) yield* stopSupervisorOnClose({ home: holder })
  const child = yield* Effect.acquireRelease(
    spawnNode({
      args: [path.join(yield* servedBundle, 'notre.mjs'), 'worker', 'join', url, '--id', id, '--home', workerHome],
      cwd: root,
      env: {
        PATH: globalThis.process.env['PATH'] ?? '',
        HOME: home,
        NOTRECODE_HOME: home,
        NOTRECODE_OPEN: '0',
        NOTRECODE_COMPILE_CACHE: 'off',
        NOTRECODE_SCRIPTED_MODEL: turns,
        NOTRECODE_ENROLLMENT_TOKEN: token,
      },
    }),
    worker => worker.kill().pipe(Effect.ignore),
  )
  const printed: Array<string> = []
  for (const output of [child.stdout, child.stderr])
    yield* output.pipe(
      Stream.decodeText,
      Stream.runForEach(words => Effect.sync(() => printed.push(words))),
      Effect.forkScoped,
    )
  yield* until(`${id} joining`, Effect.flatMap(session.call('owner', 'fleet.hosts', {}), decodeHosts), ({ hosts }) =>
    hosts.some(host => host.id === id && host.connected),
  ).pipe(Effect.tapCause(() => Console.log(`${id}'s worker printed: ${printed.join('')}`)))
  yield* fs.writeFileString(config, '{"plugins": "none"}')

  return {
    repair: fs.writeFileString(config, working),
    /** Whether anything of a start is still there: its record, or an address it serves. */
    started: Effect.map(Effect.all([fs.exists(path.join(workerHome, 'notrecode-start.json')), fs.exists(path.join(home, 'servers', 'served.json'))]), found =>
      found.includes(true),
    ),
  }
})

const chip = '[data-start-host]'
const folder = '[data-part="start-bar-row"] [data-project-chip]'
const row = (id: string) => `[data-host-option="host:${id}"]`
/** A row's hover card, which says what its one line leaves out. */
const card = (id: string) => `[data-start-host-card="host:${id}"]`
const line = (state: string) => `[data-start-line="${state}"]`
const action = (name: string) => `[data-start-action="${name}"]`

const composerTop = (page: Page) => Effect.promise(async () => (await page.locator('#message-draft').boundingBox())?.y)

const pick = (page: Page, id: string) => clickOn(page, chip).pipe(Effect.andThen(clickOn(page, row(id))))

const signedIn = (session: Session, page: Page) =>
  Effect.gen(function* () {
    const link = yield* session.loginLink('owner')
    yield* Effect.promise(() => page.goto(link))
    yield* seeAttached(page, '#connection[data-status="connected"]')
    yield* seeVisible(page, chip)
  })

/** From the menu to the thread at work on `id`, by a page: what each screen shows on the way. */
const runsOn = (options: { readonly session: Session; readonly viewport: Viewport; readonly id: string }) =>
  Effect.gen(function* () {
    const { session, viewport, id } = options
    const path = yield* Path.Path
    const shootHere = shootInto({ directory: path.resolve(import.meta.dirname, '..', '..', '..', 'plugins', 'threads', 'artifacts', 'runs-on') })
    const shoot = (page: Page, name: string) => shootHere(page, `${viewport.name}-${name}.png`)
    const machine = yield* joinMachine(session, id)
    // Its hours open in two hours: they hold agents back, and the person here starts it all the same.
    const soon = (hours: number) => Effect.map(DateTime.now, now => DateTime.formatIso(DateTime.add(now, { hours })).slice(11, 16))
    yield* session.call('owner', 'fleet.hostSet', { host: id, hours: { from: yield* soon(2), to: yield* soon(3), timeZone: 'UTC' } })
    const page = yield* session.open(viewport, viewport.name)
    const calls = yield* watchesCalls(page)
    yield* signedIn(session, page)
    const project = path.join(yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: 'notrecode-runs-on-' }), 'app')
    yield* (yield* FileSystem.FileSystem).makeDirectory(project)
    yield* session.call('owner', 'projects.add', { path: project })
    // Both machines are on one host, so the folder chosen here is there too: it goes along with the pick.
    yield* clickOn(page, folder)
    yield* clickOn(page, `[data-folder-option="pick:${project}"]`)
    yield* seeText(page, folder, 'app')

    yield* fill(page, '#message-draft', text)
    yield* clickOn(page, chip)
    // A machine marked not for threads is left out of the menu: the Fleet page is where that is set.
    yield* seeGone(page, row('archive'))
    if (viewport.name === 'desktop') {
      // The arrow keys reach a row too: the one they land on opens its card, as a rest does.
      yield* press(page, '[aria-label="Runs on"]', 'ArrowDown')
      yield* seeVisible(page, '[data-start-host-card]')
      // One line per machine; what a pick does first, its note and its hours wait in the row's hover card.
      yield* Effect.promise(() => page.locator(row(id)).hover())
      yield* seeVisible(page, card(id))
      yield* seeText(page, card(id), 'Outside agent hours · Starts NOTREcode when picked')
    } else {
      // A phone has no room for a card: the same words sit on the row's second line.
      yield* seeText(page, row(id), 'Outside agent hours · Starts NOTREcode when picked')
    }
    yield* shoot(page, '01-menu')
    yield* clickOn(page, row(id))

    // Its config cannot be read, so NOTREcode ends before it answers: the line says so, and what was started is gone.
    yield* seeText(page, line('failed'), `NOTREcode did not start on ${id}.`)
    yield* clickOn(page, action('details'))
    yield* seeText(page, `${line('failed')} code`, 'notre serve')
    assert.notMatch(yield* Effect.promise(() => page.locator(line('failed')).innerText()), /login=/u)
    yield* Effect.promise(() => page.mouse.move(1, 1))
    yield* shoot(page, '02-failed')
    assert.isFalse(yield* machine.started, 'a failed start leaves nothing')

    yield* machine.repair
    yield* clickOn(page, action('again'))
    yield* seeText(page, line('starting'), `Starting NOTREcode on ${id}. You can keep writing.`)
    yield* clickOn(page, action('cancel'))
    yield* seeGone(page, '[data-start-line]')
    yield* seeAttached(page, '[data-start-host="local"]')
    yield* until('the cancelled start ending', machine.started, still => !still)
    assert.notInclude(yield* session.call('owner', 'web.servers', {}), `"${id}"`, 'a cancelled start leaves no pairing')
    assert.strictEqual(yield* Effect.promise(() => composerValue(page.locator('#message-draft'))), text, 'the message stays')

    // The answer is held back until the pictures are taken: the start itself is the real one, and is timed on its own.
    calls.hold(operation => operation === 'fleet.hostConnect')
    const before = yield* composerTop(page)
    const began = yield* Clock.currentTimeMillis
    yield* pick(page, id)
    yield* seeVisible(page, line('starting'))
    yield* shoot(page, '03-starting')
    assert.strictEqual(yield* composerTop(page), before, 'the composer stays where it was')
    yield* press(page, '#message-draft', 'Enter')
    yield* seeText(page, line('held'), `Sends when ${id} is ready.`)
    yield* shoot(page, '04-held')
    yield* clickOn(page, action('details'))
    yield* seeText(page, line('held'), 'keeps your message as a draft')
    yield* until(`${id} ready`, session.call('owner', 'web.servers', {}), servers => servers.includes(`"${id}"`))
    yield* Console.log(`RUNS ON ${id}: ready ${(yield* Clock.currentTimeMillis) - began} ms after the pick`)

    // The page closed while it waits: the message is still a draft, and nothing was sent.
    yield* Effect.promise(() => page.close())
    const again = yield* Effect.promise(() => page.context().newPage())
    yield* signedIn(session, again)
    yield* until(
      'the draft',
      Effect.promise(() => composerValue(again.locator('#message-draft'))),
      value => value === text,
    )
    yield* seeGone(again, '[data-start-line]')
    assert.strictEqual(yield* Effect.promise(() => again.locator('#thread-elsewhere').count()), 0, 'nothing was sent')

    yield* pick(again, id)
    yield* seeAttached(again, `[data-start-host="${id}"]`)
    yield* seeGone(again, '[data-start-line]')
    yield* seeText(again, folder, 'app')
    yield* press(again, '#message-draft', 'Enter')
    yield* seeText(again, '#thread-elsewhere', `Started on ${id}.`)
    yield* clickOn(again, '#thread-elsewhere a')
    yield* seeVisible(again, '#approve')
    // Asked for a decision, the person reads which machine it is for.
    yield* seeText(again, '[data-part="thread-machine"]', id)
    yield* seeText(again, '#approval-where', `${id} · `)
    yield* shoot(again, '05-approval')
    const thread = new URL(again.url()).searchParams.get('thread') ?? ''
    assert.match(thread, new RegExp(`^server:${id}/`, 'u'))

    return { page: again, shoot, thread, project }
  })

describe('web: Runs on starts a machine of the fleet', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a pick starts NOTREcode there, the message runs there, and only a person decides in that thread',
      () =>
        Effect.gen(function* () {
          const session = yield* servedSession({
            mintedOwner: true,
            guests: ['mate'],
            agents: ['helper'],
            plugins: { fleet: { enabled: true, config: {} }, 'secret-stores': { config: { writeTo: 'file' } } },
          })
          yield* showingPages(
            session,
            Effect.gen(function* () {
              const owner = (operation: string, input: Schema.Json) => session.call('owner', operation, input)
              yield* owner('fleet.hostSet', { host: 'archive', takesThreads: false })
              yield* owner('fleet.hostSet', { host: 'attic' })

              const refused = (operation: string, input: Schema.Json) =>
                Effect.forEach(['helper', 'mate'], who =>
                  Effect.map(callerAt({ origin: session.url, token: session.tokens[who] ?? '' })(operation, input), reply =>
                    Console.log(`REFUSED ${operation} as ${who}: ${JSON.stringify(reply.body)}`).pipe(
                      Effect.andThen(
                        Effect.sync(() => {
                          assert.isFalse(reply.ok, `${operation} as ${who}`)
                          // Refused for who asks, not for a wrong input.
                          assert.match(JSON.stringify(reply.body), /"OperationDenied"|only the person whose machines these are/u, `${operation} as ${who}`)
                        }),
                      ),
                    ),
                  ).pipe(Effect.flatten),
                )

              const { page, shoot, thread, project } = yield* runsOn({ session, viewport: desktop, id: 'studio' })
              yield* refused('fleet.hostConnect', { host: 'studio' })
              const byAgent = yield* callerAt({ origin: session.url, token: session.tokens['helper'] ?? '' })('web.serverStart', {
                server: 'studio',
                title: 'Hello',
                text: 'Hello',
              })
              assert.isFalse(byAgent.ok, 'an agent starts no thread there now')
              assert.include(JSON.stringify(byAgent.body), '"OperationDenied"')

              const runs = Effect.flatMap(owner('runs.list', { threadId: thread }), decodeRuns)
              const waiting = until('a run waiting for approval', runs, all => all.some(run => run.state === 'waitingApproval')).pipe(
                Effect.map(all => all.find(run => run.state === 'waitingApproval')?.runId ?? ''),
              )
              const say = (words: string) => fill(page, '#message-draft', words).pipe(Effect.andThen(press(page, '#message-draft', 'Enter')))

              // Approve.
              yield* refused('runs.approve', { runId: yield* waiting })
              yield* clickOn(page, '#approve')
              yield* seeText(page, '#messages', 'The first file is written.')
              yield* seeText(page, '#messages', 'Answered on studio · ')
              yield* shoot(page, '06-answered')
              yield* until(
                'the thread leaving "Needs you" in the list',
                Effect.promise(() => page.locator('body').innerText()),
                words => !words.includes('Needs you'),
              )

              // Answer a question.
              yield* say('Ask me about publishing')
              yield* seeVisible(page, '[data-question="open"]')
              const [question] = yield* Effect.flatMap(owner('questions.pending', { threadId: thread }), decodeQuestions)
              yield* refused('questions.answer', { id: question?.id ?? '', selected: ['Yes'] })
              yield* clickOn(page, '[data-question="open"] [data-question-choice="Yes"]')
              yield* seeText(page, '#messages', 'Published, as you said.')

              // Reject, with the reason typed: the agent there reads both.
              yield* say('Write the notes file')
              const rejected = yield* waiting
              yield* fill(page, '#reject-reason', 'Keep the notes out')
              yield* clickOn(page, '#reject')
              yield* seeText(page, '#messages', 'Then I leave that file out.')
              const told = yield* owner('messages.list', { thread })
              assert.match(told, /the user rejected fs\.write[^"]*Keep the notes out/u, 'the agent there reads the refusal and the reason')
              const written = (name: string) => Effect.flatMap(FileSystem.FileSystem, fs => fs.exists(`${project}/${name}`))
              assert.deepStrictEqual([yield* written('first.txt'), yield* written('refused.txt')], [true, false], 'only what was approved is written')
              yield* until('the rejected turn ending', runs, all => all.some(run => run.runId === rejected && run.state === 'completed'))

              // Stop.
              yield* say('Write the second file')
              const stopped = yield* waiting
              yield* refused('agent.interrupt', { runId: stopped })
              yield* refused('runs.reject', { runId: stopped })
              yield* owner('agent.interrupt', { runId: stopped })
              yield* until('the stop', runs, all => all.some(run => run.runId === stopped && run.state === 'cancelled'))

              // Change the approval mode: the next change there runs unasked.
              const mode = { level: 'thread', id: thread, mode: 'full-access' }
              yield* refused('approvals.setMode', mode)
              yield* owner('approvals.setMode', mode)
              assert.strictEqual((yield* Effect.flatMap(owner('approvals.getMode', { thread }), decodeMode)).mode, 'full-access')
              yield* say('Write the third file')
              yield* seeText(page, '#messages', 'Written without asking.')

              // Run the plan.
              yield* owner('agent.mode', { threadId: thread, mode: 'plan' })
              yield* say('Plan the release')
              yield* seeText(page, '#messages', 'Tag the release.')
              yield* until('the planning turn ending', runs, all => all.every(run => ['completed', 'cancelled', 'failed'].includes(run.state)))
              yield* refused('agent.plan.approve', { threadId: thread })
              yield* owner('agent.plan.approve', { threadId: thread })
              yield* seeText(page, '#messages', 'The release is tagged.')

              assert.deepStrictEqual(session.pageErrors, [])
            }),
          )
        }),
      // 240 s: a browser, two installations, a worker and three server starts, each a real process on a shared host.
      240_000,
    )

    it.effect(
      'on a phone the same pick starts it, and the person approves there',
      () =>
        Effect.gen(function* () {
          const session = yield* servedSession({
            mintedOwner: true,
            plugins: { fleet: { enabled: true, config: {} }, 'secret-stores': { config: { writeTo: 'file' } } },
          })
          yield* showingPages(
            session,
            Effect.gen(function* () {
              yield* session.call('owner', 'fleet.hostSet', { host: 'archive', takesThreads: false })
              yield* session.call('owner', 'fleet.hostSet', { host: 'attic' })
              const { page, shoot } = yield* runsOn({ session, viewport: phone, id: 'tower' })
              yield* clickOn(page, '#approve')
              yield* seeText(page, '#messages', 'The first file is written.')
              yield* seeText(page, '#messages', 'Answered on tower · ')
              yield* shoot(page, '06-answered')
              assert.deepStrictEqual(session.pageErrors, [])
            }),
          )
        }),
      // 240 s: the same processes as above, on the phone's screen.
      240_000,
    )
  })
})
