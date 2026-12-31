# @notrecode/compute-ssh

Compute provider `ssh` for [@notrecode/compute](../compute/README.md): a machine is a folder on a configured machine
(`<homeRoot>/<id>`, default `.notrecode-compute/<id>`) and a worker started there over ssh.

1. ssh runs by **absolute path** (`sshPath`), `BatchMode=yes`, never through a local shell; a bare name or no machines
   leaves the provider listed as not configured with the fix in its hint.
2. The one-time token is written to **ssh's stdin** and read by the remote shell (`read -r`) into the worker's
   environment: it is on neither command line (`SshScripts.start`).
3. `spec.region` picks a machine with that region; `installCommand` runs once per machine; `workerCommand` defaults to
   `notre worker join {url}`. Destroy kills the worker by pid file and removes the folder (`SshScripts.stop`).
4. Cost: the machine's `costMicrosPerHour`.

Config: `plugins.builtin.compute-ssh`, off by default: `enabled`, and in `config` `sshPath`, `hosts[]`,
`connectTimeoutSeconds` and `tools` (schema in `src/options.ts`):

```json
{
  "plugins": {
    "builtin": {
      "compute-ssh": { "enabled": true, "config": { "sshPath": "/usr/bin/ssh", "hosts": [{ "name": "box", "target": "me@box" }] } }
    }
  }
}
```

Tests: `test/ssh.test.ts` (quoting of hostile paths and labels) and
`plugins/compute-ssh/test/adapter.system.test.ts` (a fake ssh script runs the remote script locally; the token never
appears in any argv). Real machine: the periodic check `pnpm run verify:periodic --only compute/ssh-real` (plans/17 CP2)
bundles the worker, copies it over scp and provisions on `NOTRECODE_VERIFY_SSH_TARGET`; passed 2026-11-25 on a Raspberry Pi 4.
