import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { guestExposure, toolsExposure } from '../src/index.ts'
import { expand } from './distributed-operations.ts'

/**
 * Whether a credential carrying these exposure groups reaches an operation, as the transport decides it: the expanded
 * set holds it, else `ensureExposed` answers `OperationDenied` (`packages/transport/src/exposure.ts`).
 */
const mayCall = (groups: ReadonlyArray<string>, operation: string) => expand(groups).includes(operation)

/**
 * Pins the exposure group of the operations the UI reads (plans/work/ui-parity.md W0, lead decision): a group edit that
 * widens what a `@default` client sees fails here instead of exposing anything, and a refactor that drops a read the
 * owner's UI needs fails on the @ui half. Any change to this file is a permission change, not a feature.
 */
describe('exposure groups the web UI depends on', () => {
  it('requires @admin to pair, read, or drive a browser tab', () => {
    for (const operation of ['webmcp.tab', 'webmcp.offers', 'webmcp.pairings', 'page.tools', 'page.call']) {
      assert.isTrue(mayCall(['@admin'], operation))
      assert.isFalse(mayCall(['@default', '@ui', guestExposure], operation))
    }
  })
  it('requires @admin to pair a terminal, list its actions or run one: it reads a screen and drives its composer', () => {
    for (const operation of ['tui.pair', 'tui.offers', 'tui.tools', 'tui.call']) {
      assert.isTrue(mayCall(['@admin'], operation))
      assert.isFalse(mayCall(['@default', '@ui', guestExposure], operation))
    }
  })
  it('serves traces to @admin only: a stored span carries tool inputs, paths and payloads', () => {
    const plain = expand(['@default'])
    const admin = expand(['@admin'])
    for (const operation of ['traces.list', 'traces.get']) {
      assert.notInclude(plain, operation, `${operation} reveals run payloads, so a @default client must not reach it`)
      assert.notInclude(expand(['@default', '@ui']), operation, `${operation} is not a full-tab read either`)
      assert.include(admin, operation, `@admin serves ${operation}`)
    }
  })

  it('serves federation.installation.info to a full client (@ui), not to a @default token', () => {
    assert.notInclude(expand(['@default']), 'federation.installation.info', 'federation.installation.info is a full client read')
    assert.include(expand(['@default', '@ui']), 'federation.installation.info', 'the UI names this installation')
  })

  it('keeps the device family on @admin, with devices.self the one read a paired device has', () => {
    const plain = expand(['@default'])
    const admin = expand(['@admin'])
    for (const operation of ['devices.list', 'devices.pair', 'devices.confirm', 'devices.revoke']) {
      assert.notInclude(plain, operation, `${operation} stays @admin`)
      assert.include(admin, operation, `@admin serves ${operation}`)
    }
    assert.include(plain, 'devices.self', 'a paired device sees itself')
  })

  it('serves the Workspaces and Checkpoints panel reads to a full client, never to a @default token', () => {
    const plain = expand(['@default'])
    const ui = expand(['@default', '@ui'])
    for (const operation of ['workspaces.get', 'workspaces.diff', 'checkpoints.list', 'checkpoints.diff']) {
      assert.notInclude(plain, operation, `${operation} reads a workspace's tree or a thread's past: not a @default read`)
      assert.include(ui, operation, `the panel the owner opens reads ${operation}`)
    }
    // The writes in the same family stay with the owner: a client token cannot branch or delete a workspace, or rewind.
    for (const operation of ['workspaces.create', 'workspaces.integrate', 'workspaces.remove', 'checkpoints.rewind']) {
      assert.notInclude(ui, operation, `${operation} stays @admin`)
      assert.include(expand(['@admin']), operation, `@admin serves ${operation}`)
    }
  })

  /**
   * Storing, deleting and listing the stores reveals where keys live on this machine, and `secrets.set` writes a
   * credential: `@admin` only, for a client token, a full UI token and the tool channel alike. The internal seams
   * (`secrets.lookup`, `secrets.backend.*`) carry values to the runtime's chain and are in no group at all, so no token
   * can ask for one.
   */
  it('serves the secret stores to @admin only, and no group reaches the internal seams', () => {
    for (const operation of ['secrets.backends', 'secrets.set', 'secrets.remove']) {
      assert.include(expand(['@admin']), operation, `@admin serves ${operation}`)
      assert.isTrue(mayCall(['@admin'], operation), `an @admin token reaches ${operation}`)
      for (const groups of [['@default'], ['@default', '@ui'], [toolsExposure], [guestExposure]])
        assert.isFalse(mayCall(groups, operation), `${groups.join(' + ')} must be refused ${operation}`)
    }
    const everyGroup = ['@default', '@ui', '@admin', toolsExposure, guestExposure]
    for (const internal of ['secrets.lookup', 'secrets.backend.get', 'secrets.backend.names', 'secrets.backend.set', 'secrets.backend.remove']) {
      for (const groups of [['@default'], ['@default', '@ui'], ['@admin'], [guestExposure], everyGroup])
        assert.isFalse(mayCall(groups, internal), `${internal} is internal: ${groups.join(' + ')} must be refused it`)
    }
  })

  // The `profiles.*` half (the config plugin the CLI adds) is pinned in apps/cli/test/exposure-audiences.test.ts.
  it('serves the reads the Profile tab and the thread header open, never to a @default token', () => {
    const plain = expand(['@default'])
    const ui = expand(['@default', '@ui'])
    for (const operation of ['agentPresets.list', 'agentPresets.resolve', 'todos.get']) {
      assert.notInclude(plain, operation, `${operation} is a page read, not a @default client read`)
      assert.include(ui, operation, `the owner's page reads ${operation}`)
    }
  })

  it("keeps the web's installation writes on @admin, so a page token cannot change the installation", () => {
    const ui = expand(['@default', '@ui'])
    for (const operation of ['checks.run', 'processes.restart']) {
      assert.notInclude(ui, operation, `${operation} writes the installation, a repository or a process: not a @ui write`)
      assert.include(expand(['@default', '@ui', '@admin']), operation, `the owner's page reaches ${operation}`)
    }
  })

  it('serves the sign-in requests the Access requests panel lists to @admin only, never to a client token', () => {
    const owner = expand(['@default', '@ui', '@admin'])
    const ui = expand(['@default', '@ui'])
    for (const operation of ['web.accessRequests', 'web.approveAccess', 'web.denyAccess']) {
      assert.notInclude(expand(['@default']), operation, `${operation} names who wants in: not a @default read`)
      assert.notInclude(ui, operation, `${operation} is an owner decision, not a @ui one`)
      assert.include(owner, operation, `the Access requests panel invokes ${operation}`)
    }
  })

  it('serves the inbox family to @default, since each call reaches only the caller’s own rows; the notify seams to no group', () => {
    const plain = expand(['@default'])
    const inbox = ['list', 'watch', 'counts', 'get', 'act', 'markRead', 'markAllRead', 'markSeen', 'markUnread', 'archive', 'unarchive', 'snooze']
    for (const operation of inbox.map(verb => `inbox.${verb}`)) assert.include(plain, operation, `a paired client reaches ${operation}`)
    const everyGroup = ['@default', '@ui', '@admin', toolsExposure, guestExposure]
    for (const internal of ['notify.publish', 'notify.resolve', 'notify.reconcile', 'notify.act'])
      assert.isFalse(mayCall(everyGroup, internal), `${internal} is a producer seam: no token reaches it`)
    for (const operation of inbox.map(verb => `inbox.${verb}`)) assert.isFalse(mayCall([guestExposure], operation), `a guest never reaches ${operation}`)
  })

  it('names each operation in one group only, so a read is never widened by an overlap', () => {
    const groups = { '@default': expand(['@default']), '@ui': expand(['@ui']), '@admin': expand(['@admin']) }
    for (const [name, operations] of Object.entries(groups)) {
      assert.deepStrictEqual(operations.length, new Set(operations).size, `${name} lists an operation twice`)
    }
    const seen = new Map<string, string>()
    for (const [name, operations] of Object.entries(groups))
      for (const operation of operations) {
        const other = seen.get(operation)
        assert.isUndefined(other, `${operation} is in both ${String(other)} and ${name}`)
        seen.set(operation, name)
      }
  })
})

/**
 * The page's own views moved into their plugins (`plans/work/web-ui-ownership-audit.md`): still scanned, so the move
 * keeps the coverage they had under `apps/web/src`. The other `src/ui/` islands are not scanned yet (audit row 21).
 */
const movedIslands: ReadonlyArray<string> = [
  'plugins/activity/src/ui/activity.ts',
  'plugins/backlog/src/ui/board.ts',
  'plugins/checkpoints/src/ui/checkpoints.ts',
  'plugins/inbox/src/ui/notifications.ts',
  'plugins/instructions/src/ui/instructions.ts',
  'plugins/invites/src/ui/share.ts',
  'plugins/mcp/src/ui/servers.ts',
  'plugins/members/src/ui/members.ts',
  'plugins/memory/src/ui/memory.ts',
  'plugins/models/src/ui/models.ts',
  'plugins/plugin-manager/src/ui/onboarding.ts',
  'plugins/plugin-manager/src/ui/setup-first-visit.ts',
  'plugins/portals/src/ui/portals.ts',
  'plugins/presence/src/web/follow.ts',
  'plugins/reviews/src/ui/review.ts',
  'plugins/runs/src/ui/run-control-part.ts',
  'plugins/runs/src/ui/waiting-question.ts',
  'plugins/self-improve/src/ui/improve.ts',
  'plugins/sessions/src/ui/past-sessions.ts',
  'plugins/side-chat/src/ui/side-chat.ts',
  'plugins/skills/src/ui/skills.ts',
  'plugins/team/src/ui/team.ts',
  'plugins/tools-core/src/ui/approval-mode.ts',
  'plugins/triggers/src/ui/triggers.ts',
  'plugins/web-auth/src/ui/access-requests.ts',
  'plugins/web-auth/src/ui/browsers.ts',
  'plugins/web-auth/src/ui/phone-lock.ts',
  'plugins/web-auth/src/ui/sign-out-timer.ts',
  'plugins/webmcp/src/web/page-agent.ts',
]

/** The source files the page runs: the shell under `apps/web/src`, every plugin's `ui/` module and the moved islands. */
const webSource = (file: string) => file.startsWith('apps/web/src/') || /^plugins\/[^/]+\/ui\//u.test(file) || movedIslands.includes(file)

/** A contract definition: the exported name a page imports, and the operation id that name stands for. */
const definitionFile = (file: string) => /^(?:packages|plugins|apps)\/[^/]+\/src\//u.test(file)

const sourceFile = /\.(?:[cm]?[jt]s|tsx)$/u

/** `client.invoke(contract, …)`, `client.invokeById('id', …)` and `client.stream(contract, …)`: the first argument. */
const callSite = /\.(?:invoke|stream|invokeById)\(\s*([\s\S]*?)(?=,|\))/gu

/** A one-line description of an argument, for a failure that names the file and line. */
const lineOf = (text: string, index: number): number => text.slice(0, index).split('\n').length

/** Local names introduced by `import { contract as local } from '…'`, so an aliased contract resolves. */
const importAliases = (text: string): ReadonlyMap<string, string> => {
  const aliases = new Map<string, string>()
  for (const statement of text.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+['"][^'"]+['"]/gu))
    for (const part of (statement[1] ?? '').split(',')) {
      const [original, alias] = part.trim().split(/\s+as\s+/u)
      if (original !== undefined && alias !== undefined && original !== '') aliases.set(alias.trim(), original.trim())
    }
  return aliases
}

/**
 * Calls whose operation id is only known at runtime, with the reason they are not a page control: each one names an id
 * another read supplied, and the transport still checks it as for any client.
 */
const runtimeDispatch = (file: string, argument: string) =>
  // The onboarding step's command runs the id `onboarding.status` named (`RunOnboardingAction`, in plugin-manager's view).
  (file === 'plugins/plugin-manager/src/ui/onboarding.ts' && argument === 'operation') ||
  // The palette's tool forms: `tools.list` names the operation each form runs, by id and JSON in/out.
  (file === 'apps/web/src/web/views/palette-tools-body.ts' && argument === 'operation') ||
  // A palette form's picker reads the list operation its field's completion source names (`tools.list`, by id).
  (file === 'apps/web/src/web/views/palette-tools-body.ts' && argument === 'source.list') ||
  // The replay player's transport forwards whichever operation the page calls to the recording; it calls nothing itself.
  (file === 'plugins/replay/src/web/transport.ts' && argument === 'operation') ||
  // The page's client forwards every call to the transport, holding the ones a newer server's contract refuses.
  (file === 'apps/web/src/web/kernel-client.ts' && argument === 'operation') ||
  // `client.stream(operation, input, { linger })` names its linger key; the key is not an operation id.
  (file === 'plugins/threads/src/ui/thread-view-part.ts' && argument === 'key') ||
  // The composer's `/` menu: a plugin's `ComposerCommand` (`ui.contributions`) names the operation its row runs.
  (file === 'apps/web/src/web/views/mention-composer.ts' && argument === 'run.operation') ||
  // The composer's `@` list: each plugin's `MentionSource` (`ui.contributions`) names the query its section reads.
  (file === 'apps/web/src/web/views/mention-rows.ts' && (argument === 'source.operation' || argument === 'skillSource.operation')) ||
  // The composer's ⋯ menu: the same `ComposerCommand` runs, from the entries `ui.contributions` lists.
  (file === 'plugins/threads/src/ui/composer-more-component.ts' && argument === 'payload.operation') ||
  // A plugin's page command (`PageCommand.run`): the operation its contribution names, checked on the server as any call.
  // Its `PageCommand.rows`: the query the palette reads for that command's rows, checked the same way.
  (file === 'apps/web/src/web/views/palette-component.ts' && argument === 'rows.operation') ||
  // A page command that opens a panel from an answer (`OpenPanel.from`, `ui.contributions`): the operation its plugin
  // names (`terminal.run`), checked on the server as any call.
  (file === 'apps/web/src/web/shell/shell-update.ts' && argument === 'operation') ||
  // A palette tab (`PaletteScope`, `ui.contributions`): the query its plugin names for its rows, and the facts it reads.
  (file === 'apps/web/src/web/views/palette-scopes.ts' && (argument === 'read.operation' || argument === 'facts.operation')) ||
  // The palette's quick add (`PaletteScope.capture`, `ui.contributions`): the operation its plugin declares for the typed
  // title, with the input that declaration built, checked on the server as any call.
  (file === 'apps/web/src/web/views/palette-capture.ts' && argument === 'input.operation') ||
  (file === 'apps/web/src/web/views/palette-tools-body.ts' && argument === 'request.operation') ||
  // A panel kind's count pill (`PanelKind.badge`): the query its plugin names, checked on the server as any call.
  // The new-thread start bar's host call: it forwards the operation its caller names to this server, or to a paired one
  // through `web.serverInvoke` (itself a literal there), checked on the server as any call.
  (file === 'packages/web-plugin/src/host-call.ts' && (argument === 'request.operation' || argument === 'operation')) ||
  // A plugin island's client: it forwards whatever operation the island names, checked on the server as any call.
  (file === 'apps/web/src/web/shell/plugin-island.ts' && argument === 'operation') ||
  // A plugin module's `api.stream`: it follows whatever subscription the module names (`presence.changed`, scanned in the
  // module itself), checked on the server as any call.
  (file === 'apps/web/src/web/shell/plugin-contributions.ts' && argument.startsWith('encodedOperation(operation')) ||
  // A run card's declared answer: the operation its plugin's `ApprovalView` (`ui.contributions`) names, checked on the server.
  (file === 'plugins/runs/src/ui/run-control-part.ts' && argument === 'operation') ||
  // A change card's notes, read again (`ProposedChange.notesNow`): the query the guard that asked names
  // (`agentPresets.reach`, which its contract gives to `ui`), checked on the server as any call.
  (file === 'plugins/runs/src/ui/run-control-part.ts' && argument === 'operationId') ||
  // The inbox ask row's chips run the same declared answers.
  (file === 'plugins/inbox/src/ui/notifications.ts' && argument === 'input.operation') ||
  // A reference chip's lookup: the operation its plugin's `MentionSource.chip.read` names (R13-D), checked on the server.
  (file === 'apps/web/src/web/views/mention-labels.ts' && argument === 'read.operation') ||
  // A setting's id picker: the query its plugin's config Schema names (`x-source`), checked on the server as any call.
  (file === 'plugins/config/src/ui/settings-form.ts' && argument === 'source.operation') ||
  (file === 'apps/web/src/web/shell/panel-badge-counts.ts' && (argument === 'source.badge.operation' || argument.startsWith('encodedOperation(watch')))

const workspaceSources = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = path.resolve(yield* path.fromFileUrl(new URL('../../../', import.meta.url)))
  const files = (yield* fs.glob(
    [
      '**/*',
      '!**/node_modules',
      '!**/dist',
      '!plugins/*/artifacts',
      '!packages/*/artifacts',
      '!docs/artifacts',
      '!docs/guide/artifacts',
      '!deploy/artifacts',
      '!verification/artifacts',
      '!poc/*/.venv',
      '!.tmp',
    ],
    { root },
  )).filter(file => sourceFile.test(file))

  const read = (file: string) => fs.readFileString(path.join(root, file))
  return { files, read }
})

/**
 * Every operation id the page invokes, collected from its sources: the shell under `apps/web/src` and every plugin's
 * `ui/` module (islands included). The argument is a contract imported from a plugin's `contracts.ts`, or an id string
 * when the page carries no contract (`invokeById`, plugin UI modules). Contract identifiers resolve through the
 * `defineOperation` export that owns them; an ambiguous or unresolved one fails instead of being skipped.
 */
const operationsThePageInvokes = Effect.gen(function* () {
  const sources = yield* workspaceSources
  const definitionTexts = yield* Effect.forEach(sources.files.filter(definitionFile), file => Effect.map(sources.read(file), text => ({ file, text })), {
    concurrency: 32,
  })
  const contractOf = new Map<string, string>()
  const ownerOnly = new Set<string>()
  const declared = new Set<string>()
  for (const { file, text } of definitionTexts) {
    for (const match of text.matchAll(/export const (\w+)\s*=\s*defineOperation\(\{/gu)) {
      const name = match[1]
      const head = text.slice(match.index, match.index + 400)
      const found = /id:\s*'([^']+)'/u.exec(head)
      const operation = found?.[1]
      if (name === undefined || operation === undefined) continue
      // The contract's own flags, next to `id` and `kind`: `ownerOnly: true` (the owner alone reaches it) and the
      // audiences it declares (`exposure: [...]`), which reach a group even where this runtime does not load its plugin.
      if (/\n\s*ownerOnly:\s*true,/u.test(head)) ownerOnly.add(operation)
      if (/\n\s*exposure:\s*\['/u.test(head)) declared.add(operation)
      const previous = contractOf.get(name)
      assert.isTrue(
        previous === undefined || previous === operation,
        `${name} is defined as both ${String(previous)} and ${operation} (${file}); the collector cannot resolve it`,
      )
      contractOf.set(name, operation)
    }
  }
  assert.isAbove(contractOf.size, 100, 'the source scan reached the contract definitions')

  const webFiles = sources.files.filter(webSource)
  assert.isAbove(webFiles.length, 30, 'the source scan reached the page and its plugin UI modules')
  const invoked = new Map<string, string>()
  for (const file of webFiles) {
    const text = yield* sources.read(file)
    const aliases = importAliases(text)
    for (const match of text.matchAll(callSite)) {
      const argument = match[1]?.trim() ?? ''
      // `new Blob(…).stream()` is a web stream, not an operation call.
      if (argument === '') continue
      const where = `${file}:${lineOf(text, match.index)}`
      // A template literal is a stream key (`agent:${threadId}`), not an operation id.
      if (argument.startsWith('`')) continue
      if (runtimeDispatch(file, argument)) continue
      const literal = /^'([^']+)'$/u.exec(argument)
      if (literal !== null && literal[1] !== undefined) {
        invoked.set(literal[1], where)
        continue
      }
      const named = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/u.exec(argument)
      // `invokeById(webPublicOrigin.id, …)` names the contract before its `.id`.
      const segments = argument.split('.')
      const contract = segments.length > 1 && segments.at(-1) === 'id' ? segments.at(-2) : segments.at(-1)
      const names = named === null ? (argument.match(/[A-Za-z_$][\w$]*/gu) ?? []) : [contract ?? '']
      const resolved = names.flatMap(name => {
        const original = aliases.get(name) ?? name
        const id = contractOf.get(original)
        return id === undefined ? [] : [id]
      })
      assert.isNotEmpty(resolved, `the collector could not resolve the operation ${argument} called at ${where}`)
      for (const id of resolved) invoked.set(id, where)
    }
  }

  assert.isAbove(invoked.size, 60, "the call-site scan reached the page's operations")
  return { invoked, ownerOnly, declared }
})

/**
 * The page ships to the owner's browser, and the owner's session reaches every operation the server registers
 * (`OwnerAuthorities.of`: `server.expose` limits other callers). What is worth pinning is where each id the page invokes
 * lives: one in no group at all is reachable by the owner alone and by no paired client, so it belongs in `@ui` (a read)
 * or `@admin` (a write) unless its contract says `ownerOnly: true`. A page control that must stay refused
 * is listed in `refusedByDesign` with its reason.
 */
const refusedByDesign: ReadonlyArray<{ readonly operation: string; readonly reason: string }> = []

describe('the operations the page invokes', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect(
      'are all named by an exposure group or declared owner-only by their contract',
      () =>
        Effect.gen(function* () {
          const { invoked, ownerOnly, declared } = yield* operationsThePageInvokes
          for (const operation of ['web.accessRequests', 'web.approveAccess', 'web.denyAccess'])
            assert.isTrue(invoked.has(operation), `the Access requests panel invokes ${operation}; the scan missed the island`)
          const named = [...expand(['@default', '@ui', '@admin']), ...ownerOnly, ...declared]
          const refused = new Map(refusedByDesign.map(entry => [entry.operation, entry.reason]))
          const missing = [...invoked]
            .filter(([operation]) => !named.includes(operation) && !refused.has(operation))
            .map(([operation, where]) => `${operation} (${where})`)
          assert.deepStrictEqual(
            missing,
            [],
            'the page invokes operations no exposure group names; add each to @ui (a read) or @admin (a write), or mark its contract `ownerOnly: true`',
          )
          assert.deepStrictEqual(
            [...refused.keys()].filter(operation => named.includes(operation)),
            [],
            'a refusedByDesign entry is actually served to some caller: drop the entry or move the control out of the page',
          )
        }),
      // Justified: the scan reads the contract definitions and every page source (~700 files) from disk; measured ~2 s
      // on an idle machine, and the suite shares one module graph with spawn-heavy files.
      15_000,
    )
  })
})
