/**
 * Starts the command again after hold.pl stood in for it. The workspace may have changed since: a file somebody is editing must
 * not read as a red run, which exit 1 would say.
 */
import('./main.ts').catch((error: unknown) => {
  const id = process.argv.at(-1) ?? '<id>'
  // A preflight's stamp is written only by the command that collects it (after.ts), so it needs that command again.
  const preflight = /"_tag":"preflight"/u.test(process.env.NOTRECODE_TEST_REMOTE_AFTER ?? '')
  console.error(
    `The run is fine, but this workspace's test:remote does not load now: ${error instanceof Error ? error.message : String(error)}\nCollect it once that is repaired, or from another workspace, with: node --run test:remote -- wait ${id}${preflight ? `\nThe preflight's stamp is not written until it is collected: run the same preflight again, with its --full if it had one, once that is repaired.` : ''}`,
  )
  process.exitCode = 75
})
