# @notrecode/secret-stores

A pasted key needs somewhere to live. This plugin is that place, behind one contract: a `secret:ALIAS` reference resolves
from the environment first (`NOTRECODE_SECRET_<ALIAS>`, or the variable the `secrets` mapping names), then from the stores
this plugin registers, in the declared order. Nothing changes for an installation that only exports variables.

## What it provides

| Operation           | Kind     | Notes                                                                                                                  |
| ------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------- |
| `secrets.set`       | mutation | Stores a value under an alias (or a provider's derived alias) and answers the `secret:` reference to configure instead |
| `secrets.remove`    | mutation | `confirm: true` required. Reads every readable store first: an unreadable one aborts the removal instead of guessing   |
| `secrets.backends`  | query    | Every store: ready/locked/missing/unsupported, where it keeps values, the one command that fixes it, the lookup order  |
| `secrets.lookup`    | query    | Internal: the runtime's resolution chain calls it, and no exposure group lists it. A value never crosses a transport   |
| `secrets.backend.*` | seam     | Internal: `get`, `names`, `set` and `remove` per store, matched on its id, called only by the four operations above    |

In the web UI (`src/ui-metadata.ts`): Settings › Secrets (`src/ui/secrets.ts`), the table over `secrets.list` with
reveal, copy, replace and remove, and the picker every `secret-ref` setting draws (`src/ui/secret-picker.ts`).

## Backends

| Backend          | Platform | Store                                                                                         | Writable |
| ---------------- | -------- | --------------------------------------------------------------------------------------------- | -------- |
| `keychain`       | macOS    | the login keychain through `/usr/bin/security`, service `notrecode` (or `notrecode-<hash>`)   | yes      |
| `secret-service` | Linux    | the Secret Service keyring through `secret-tool`, service `notrecode` (or `notrecode-<hash>`) | yes      |
| `wincred`        | Windows  | row only: the Credential Manager is a later opt-in plugin, so it reports `unsupported`        | no       |
| `file`           | all      | `<home>/secrets/store.json`, mode 0600 in a 0700 directory, plain JSON                        | yes      |

A value only ever reaches a store on stdin: `security -i` reads the write as a command, and `secret-tool store` takes the
raw stream, so it never appears in `ps`, in a shell history or in a span. The keychain refuses a value it could not give
back whole (longer than about 4000 characters, or outside printable ASCII) and names the file store instead. Each store's row
carries its state and the one command that fixes it (`security unlock-keychain …`, `sudo apt install libsecret-tools`,
`notre config set secret-stores.writeTo file`).

`secrets.set` with `replace` writes the new value first, reads it back, and only then clears the other stores. A write that
is refused, or that a store did not keep whole, leaves the earlier value where it was, and the message says so.

The service name is `notrecode` for `~/.notrecode` and `notrecode-<first 8 hex of sha256(home)>` for any other home, so a
scratch home, a test (`notrecode-test-<random>`, deleted after) or a second installation never reads this person's items.
On a machine with no session bus (`DBUS_SESSION_BUS_ADDRESS` unset) or a locked keyring, the store reports why and
`secrets.set` falls back to the file store, naming that file in its output.

The file store refuses to read a file anyone else can read (`mode 600`) and says `chmod 600 <path>`; it writes to a
temporary file and renames, so a reader never sees half a document. It is the store every platform has, which is why it
ships on by default; `installation.doctor` warns while it is what a new key lands in, and names the keyring's next
command. Vault backends (`plugins/secret-vaults`) register themselves when their plugins load, each with its own row.

Values are `Redacted` end to end and never leave the server: not in `secrets.list`, not in a span, not in an error.
Spans carry the alias and the backend only. A value with a line break is refused, so it never reaches a command line.

The real keychains are opt-in tests (`NOTRECODE_TEST_KEYCHAIN=1`, `NOTRECODE_TEST_SECRET_TOOL=1`): a normal run never writes
to this person's keychain.

## Configuration

| Setting                 | Default | What it does                                                                                                  |
| ----------------------- | ------- | ------------------------------------------------------------------------------------------------------------- |
| `secret-stores.order`   | `[]`    | Backend ids in lookup order; ids it does not name follow by their own number (keyring 10, vaults 20, file 90) |
| `secret-stores.writeTo` | `auto`  | Where `secrets.set` writes: a backend id, or `auto` for the first ready writable one                          |
