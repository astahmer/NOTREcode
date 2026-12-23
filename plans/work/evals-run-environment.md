---
work: plan
id: zbsshstp
workstream: rcjhw814
short: Evalenv
audience: internal
---
# Eval runs without the server's environment

- [ ] An eval run and a command scorer get only the environment variables they need, plus the key of the one listed account that pays, never the rest of the server's environment ^faahsa7n

Status: `CANDIDATE`, not started. The lead asked for this write-up on 2026-12-23, after the skill-bench rework (pull
request 107) and said not to start on it yet.

## The problem

`evals` refuses to pay with an API key nobody listed, but it still hands such a key to the processes it starts:

1. `spawnNotre` in `plugins/evals/src/runner.ts` starts each `notre` process of a run with `extendEnv: true`. It replaces
   `HOME`, `NOTRECODE_HOME` and `NOTRECODE_PROJECT`, and passes on every other variable of the server.
2. The `command` scorer in `plugins/evals/src/scorers.ts` runs `sh -c` with `extendEnv: true` and replaces nothing, so it
   also gets the person's real `HOME`.

So a plugin a configuration turns on can spend a key nobody listed for evals (`decide` with Jev on resolves
`secret:JEV_API_KEY` from `NOTRECODE_SECRET_JEV_API_KEY`), and a command in a task can print any key the server holds.
Results also depend on the machine: two servers with other variables do not run the same eval.

Turns on a subscription account are not part of this: they are ordinary `agent.run` turns, whose environment
`agent-runtimes` builds.

## Proposed fix

1. **One function builds the environment**, used by both places, with `extendEnv: false`. It keeps a short list of names
   from the server: `PATH`, `TMPDIR`, `LANG`, `LC_*`, `TZ`, `USER`, `LOGNAME`, `SHELL`, `NODE_EXTRA_CA_CERTS`,
   `SSL_CERT_FILE`. A list of allowed names, not of removed ones: a new provider's key is then kept out without an edit.
2. **The paying key is passed by name.** The server resolves the listed account's `secret:ALIAS` and sets only
   `NOTRECODE_SECRET_<ALIAS>`, only on the process of the turn that account pays for. Setup commands, scripted runs and
   scorers get no key. This matters for the fix to work at all: the run resolves its key from the inherited environment
   today, so step 1 alone would break every API-model run. It should also make a key kept in the server's own secret
   store usable, since the run's empty home cannot see that store.
3. **Scorers get the same list and the run's scratch `HOME`.**
4. **A setting for the rest:** `evals.environment`, a list of variable names to pass on, empty by default, for a machine
   that needs a proxy or a tool's own variable. Proxy addresses are not in the default list because they can hold a password.

## Proof

Red before, green after, with fake values and the scripted model:

1. With `OPENAI_API_KEY` and `NOTRECODE_SECRET_JEV_API_KEY` set on the server, neither the run nor a scorer sees them.
2. A run paid by a listed API account sees that account's key and no other; its setup commands and scorers see none.
3. A name in `evals.environment` arrives; `PATH` still finds `notre`, `node` and `git`.

## Risks and limits

1. A task whose check relied on an inherited variable or the real `HOME` (a package cache, a git identity) will fail until
   the name is listed. Each task in `.notrecode/evals/` needs its checks run once under the short list to find out.
2. The model's own shell in an API-paid run may still read the one key that pays for it. Whether the shell tool drops
   `NOTRECODE_SECRET_*` was not checked; look at that first.
3. This does not limit files or the network: a command can still read what the user account can read. That is
   [os-sandbox](os-sandbox.md).
