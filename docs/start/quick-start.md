# Quick start

From nothing to a first answer in five minutes: install `notre`, run the guided setup, ask a question, open the UI, invite
someone. No account is needed to look around: until a model is connected, every command that would answer a turn says
how to connect one instead.

## 1. Install

macOS and Linux take a release binary from the public mirror. One line does the whole install: it reads
`cli/latest.txt` for the newest version, downloads this machine's asset, checks it against that version's
`SHA256SUMS` and refuses on a mismatch, then puts `notre` in `~/.local/bin`.

<!-- doc-skip: downloads and installs a release binary, and ~/.local/bin must be on PATH -->

```sh
curl -fsSL https://pub-03b1bc87d4bf4953be2823797a4755e0.r2.dev/cli/install.sh | sh
```

The installer is `deploy/install/install.sh`, published beside the assets: no sudo, nothing written outside
`~/.local/bin` (`NOTRE_INSTALL_DIR` moves it), and a binary whose hash does not match is never installed. Re-running the
same line is the update path. On a terminal it then starts `notre setup --web`; piped, in CI, or with `--no-setup` it
prints that as the next command instead, and `NOTRE_SETUP=1` starts it when stdout is not a terminal.

By hand, the same thing with the checksum visible: `cli/latest.txt` names the newest version's folder, `SHA256SUMS`
holds the checksums, and the binary is the same one the GitHub Release holds.

<!-- doc-skip: downloads a release binary from the network, and ~/.local/bin must be on PATH -->

```sh
(
  set -e
  BASE="$(curl -fsSL https://pub-03b1bc87d4bf4953be2823797a4755e0.r2.dev/cli/latest.txt)"  # .../cli/<version>/
  case "$(uname -sm)" in
    "Darwin arm64") ASSET=notre-darwin-arm64 ;;
    "Darwin x86_64") ASSET=notre-darwin-x64 ;;
    "Linux x86_64") ASSET=notre-linux-x64 ;;
    "Linux aarch64") ASSET=notre-linux-arm64 ;;
    *) echo "no release binary for $(uname -sm)"; exit 1 ;;
  esac
  mkdir -p "$HOME/.local/bin"
  cd "$HOME/.local/bin"
  curl -fsSL "${BASE}${ASSET}" -o "$ASSET"
  curl -fsSL "${BASE}SHA256SUMS" | grep " $ASSET\$" | shasum -a 256 -c -
  mv "$ASSET" notre
  chmod +x notre
  ./notre --version
)
```

Working from a checkout instead? Install its dependencies once, then put `notre` on your `PATH` as a launcher that runs the
checkout's entry with the checkout's Node: an edit is live on the next command. In this repository that launcher comes
from nixfiles' [`devClis`](https://github.com/astahmer/nixfiles/blob/main/docs/dev-clis.md), which also gives `notre-update`
(moves the checkout to its tracked revision and reinstalls it); anywhere else an alias does the same.

<!-- doc-skip: runs in your own checkout, not on a scratch installation -->

```sh
pnpm install
alias notre="node $PWD/apps/cli/src/main.ts"
```

## 2. Set up

`notre setup` is the guided run: trust this project, adopt a Claude Code, Codex, OpenCode or Copilot sign-in (or add an API
key), pick the default model, choose what agents may do unasked. Each step can be skipped, the run resumes where it
stopped, and its last line says what is still missing, if anything. Piped, it prints a count line (`setup: 3 blocking,
…`), then every step that blocks with its own action, the next one first (`notre --json setup` prints every step as
data), and both exit non-zero while anything required is left, so an installer can tell: on a machine with no sign-in yet,
`harness/model-source` and `next: notre accounts adopt` are among them, and the exit code is 1 until a model answers.

<!-- doc-run: exit 1 -->

```sh
notre setup
```

`notre setup --yes` runs the same steps unattended, adopting the sign-ins it finds and setting the default agent;
`notre setup --web` opens the same steps as the web UI's setup page, starting `notre serve` when none runs. `notre doctor` reports what is configured afterwards, and
`notre accounts list` shows the accounts a turn can run on.

## 3. Ask a question

`notre` on a terminal opens the REPL: type a message, press Enter, read the answer as it streams. `notre -p` runs one turn,
prints the answer and exits, which is what a script wants.

<!-- doc-run: exit 1 -->

```sh
notre -p "What does this project do?"
```

<!-- doc-run -->

```sh
notre threads list
```

Nothing answers a turn until a model is connected, and the failure says so instead of looking like a bug: the `error:`
line names the agent the turn needed a model for, and the `hint:` line names the two ways to give it one — `notre setup`
to connect an account, or pick one in the composer's model picker and press Use for new threads — then ask again. The turn is a
durable run once a model answers: `notre runs list` shows it, and a turn that parks on a permission request resumes with
`notre runs approve` from any terminal.

## 4. Open the web UI

`notre serve` serves the page itself: it prints its address, then a one-use sign-in link (a QR code too, on a terminal).
With no `server.tokens` it mints the owner token on loopback or a tailnet address (stored in `NOTRECODE_HOME/secrets`, mode
`0600`, never printed); a public bind refuses with the one-line fix instead of asking you to edit JSON. That owner
credential, and the browser sessions it signs in, carry the owner's own grant (`@default`, `@ui` and `@admin`), so the
page works on a fresh home without editing `server.expose`; every other token still gets `server.expose` and nothing
more. `notre web sign-in` mints another sign-in link whenever one expires. From a checkout the page is one build away, into
`apps/web/dist`; a release binary carries it already.

<!-- doc-skip: runs a long-lived server -->

```sh
node apps/web/src/build.ts   # a checkout only: builds the served page into apps/web/dist
notre serve
```

Open the printed link (one use, ten minutes) in a browser on this machine. A token that is not the owner's (a phone, a
CI token) reaches the page's operations only when `server.expose` names `@ui`: run
`notre config set server.expose '["@default","@ui"]'` for that case.

## 5. Invite someone

Pairing goes through a relay this installation dials out to: `notre plugins enable relay`,
`notre config set relay.url wss://…`, `notre config set relay.appUrl https://…`, then `notre serve` holds the connection.
Coming: a hosted relay, so this works without running one.

1. A phone or another device: `notre pair` prints a one-use link and a QR code; `--scope` and `--expires` decide what the
   device may do and for how long.
2. Someone helps you on this machine: `notre get-help` prints the session's terms and a code the helper pastes into
   `notre join`; `notre assist` is the helper's side.
3. Another installation: with federation enabled, `notre share <thread> --with <their did>` hands it a signed, revocable
   capability and they run `notre accept '<invitation>'`; `notre federation id` prints yours.

<!-- doc-skip: needs a relay and a running server -->

```sh
notre pair
```

Coming: an invite link that adds a person without a relay.

## Next

1. [Concepts](concepts.md): the words the rest of these docs use, one command each.
2. [What you can do](../guide/what-you-can-do.md): one task per section, with the command that does it.
3. [Plugin catalog](../catalog/README.md) and [Build your profile](/builder/): what each built-in does, and how to pick.
4. In the terminal: `notre guide start` repeats these five steps, and `notre guide commands` lists every command.

<!-- doc-run -->

```sh
notre guide start
```
