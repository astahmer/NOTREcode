---
readme: plugins/compute-ssh/README.md
---

Lets the harness start temporary workers on machines you already reach over SSH, so runs and tests can use your own hardware without a cloud account. Off by default.

## Use cases

1. **Use the machines you already have**: a build box or a home server becomes an on-demand worker.
2. **No cloud account**: ssh by absolute path with `BatchMode=yes`, never through a local shell.
3. **Choose how the worker gets there**: each `compute-ssh.hosts` entry's `installCommand` installs it on that machine and its `workerCommand` starts it, your commands on your machines.

## Key settings

1. `compute-ssh.hosts`: the machines workers may start on.
2. `compute-ssh.sshPath`: the absolute path of the ssh client.
3. `workerCommand` and `installCommand` on each `compute-ssh.hosts` entry: how the worker starts and installs on that machine.
