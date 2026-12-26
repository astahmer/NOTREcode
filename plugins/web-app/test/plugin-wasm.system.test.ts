import { assert, it } from '@effect/vitest'
import { launchBrowser, mintOwnerLink, platform, runNotre, servedBundle, startServe } from '@notrecode/web-testing'
import { Effect, FileSystem, Path } from 'effect'

/** Run inside a real plugin module. Playwright's own evaluation context can bypass the document policy. */
const panel = `
export default api => {
  // (module (func (export "f") (result i32) i32.const 42))
  const bytes = new Uint8Array([0,97,115,109,1,0,0,0,1,5,1,96,0,1,127,3,2,1,0,7,5,1,1,102,0,0,10,6,1,4,0,65,42,11])
  const attempt = run => {
    try { return run() } catch (error) { return error.name }
  }
  const results = [
    attempt(() => new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports.f()),
    attempt(() => eval('1')),
    attempt(() => new Function('return 1')()),
  ]
  const events = api.ui.UiSchema.TaggedEnum({})
  const component = api.html.Html.component({
    name: 'PolicyProbe', model: api.Schema.Struct({}), message: api.ui.UiSchema.TaggedEnum({}), events,
  }).make({
    init: () => ({}),
    update: {},
    view: h => h.div.attr('data-plugin-policy', '').children(results.join(',')),
  })
  return { component, events }
}
`

it.layer(platform, { excludeTestServices: true })(it => {
  it.effect(
    'the served page lets an installed panel run WebAssembly and refuses eval and new Function',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const scratch = yield* fs.makeTempDirectoryScoped()
        const home = path.join(scratch, 'home')
        const cwd = path.join(scratch, 'project')
        const source = path.join(scratch, 'scratchpad')
        yield* fs.makeDirectory(home)
        yield* fs.makeDirectory(cwd)
        yield* fs.copy(path.resolve(import.meta.dirname, '../../../docs/guide/hello-panel'), source)
        yield* fs.writeFileString(path.join(source, 'ui/note.js'), panel)

        // Plugin installation resolves runtime dependencies beside the CLI, as it does under apps/cli/dist.
        const dist = yield* fs.makeTempDirectoryScoped({ directory: path.resolve(import.meta.dirname, '../../../apps/cli'), prefix: 'wasm-panel-' })
        yield* fs.copy(yield* servedBundle, path.join(dist, 'bundle'))
        const bundle = path.join(dist, 'bundle', 'notre.mjs')
        const install = yield* runNotre({ home, cwd, bundle, args: ['plugins', 'add', source] })
        assert.strictEqual(install.code, 0, install.stderr)
        const { url } = yield* Effect.acquireRelease(startServe({ bundle, home, cwd, env: {} }), ({ child }) => child.kill().pipe(Effect.ignore))
        const link = yield* mintOwnerLink({ url, home })
        const browser = yield* launchBrowser()
        yield* Effect.promise(async () => {
          const page = await browser.newPage()
          const errors: Array<string> = []
          page.on('pageerror', error => errors.push(error.message))
          await page.addInitScript(() => {
            document.addEventListener('securitypolicyviolation', event => document.documentElement.setAttribute('data-policy-error', event.effectiveDirective))
          })
          const response = await page.goto(link)
          assert.include(response?.headers()['content-security-policy'] ?? '', "'wasm-unsafe-eval'")
          await page.locator('#connection[data-status="connected"]').waitFor({ state: 'attached' })
          await page.locator('#message-draft').waitFor()
          // The two deliberate refusals below are expected only after opening the panel.
          assert.isNull(await page.locator('html').getAttribute('data-policy-error'))
          assert.deepStrictEqual(errors, [])
          await page.keyboard.press('ControlOrMeta+K')
          await page.locator('#palette-input').fill('scratchpad')
          await page.locator('#palette-list [data-active="true"]', { hasText: 'Open Scratchpad' }).waitFor()
          await page.locator('#palette-input').press('Enter')
          assert.strictEqual(await page.locator('[data-plugin-policy]').innerText(), '42,EvalError,EvalError')
        })
      }).pipe(Effect.scoped),
    // Build the served CLI, install the plugin and start a scratch server and browser.
    240_000,
  )
})
