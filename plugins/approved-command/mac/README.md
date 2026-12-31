# approve-command (Mac)

Shows the exact command a request will run and asks for Touch ID before signing it. It saves typing the administrator password and makes the command, its arguments and the agent's reason visible before anything is signed. It records the person's approval of the exact command; it does not prevent an agent from asking.

## Files

The program keeps three files in `~/Library/Application Support/NOTREcode approved command/` (mode 0700, regular files mode 0600):

- `key.blob`: the CryptoKit Secure Enclave P-256 key (`WhenUnlockedThisDeviceOnly`, `privateKeyUsage` and `biometryCurrentSet`, no password fallback).
- `machines.json`: the pinned helper Ed25519 public keys, by machine name.
- `lock`: the `flock` file that allows one approval at a time.

## Modes

- `approve-command create-key` creates the Secure Enclave key, stores `key.blob` and prints the public key (PKIX DER, base64) and its code (SHA-256 of the DER bytes, hex in groups of four). It refuses when a key exists.
- `approve-command add-machine <name> <helper Ed25519 public key base64>` pins a helper key in `machines.json` and prints its code the same way. It refuses to replace an existing name. The name must match `^[a-z0-9][a-z0-9-]{0,62}$`, and the key is 32 base64-encoded bytes.
- `approve-command remove` removes `key.blob`, `machines.json` and `lock`, then the folder when it is empty. It refuses while an approval is open or when one of those paths is a folder.
- `approve-command approve` reads one JSON line from standard input, at most 64 KiB:

  `{"op":"pending","request":"<base64 of the signed request bytes>","helperSignature":"<base64 Ed25519 over \"notrecode-approved-command helper 1\\n\" + request bytes>","reason":"..."}`

  It checks the JSON strictly, the base64, the request lines in order (printable ASCII, fixed values `run-as: root`, `folder: /`, `seconds: 120`, 64-character lowercase hex number, lowercase hex machine-key), the pinned machine, the machine-key hash, the helper signature and the 400-character prompt limit. Then it shows a non-activating panel with the machine name, the numbered arguments, the agent's reason (control and non-ASCII characters escaped as `\u{...}`, at most 300 characters) and a 120-second countdown.

  Only the "Approve with Touch ID" button opens the system Touch ID prompt, with the text `run on <machine> as root: <arguments>` (each argument quoted in `'...'` when it contains anything outside `A-Z a-z 0-9 @ . _ : / = + , -`). The Secure Enclave key signs exactly the received request bytes; the signature is verified with the public key before it is written. The program writes one line to standard output: `{"op":"approve","signature":"<base64 ASN.1 DER ECDSA P-256 signature>"}` or `{"op":"refuse"}`. A refusal writes its reason and next step to standard error and exits non-zero.

  Cancel, close, Escape, "Refuse", timeout, a locked screen or any error refuses. At the time limit the `LAContext` is invalidated and the panel closes. A second `approve` process refuses while one is open.

After the set of fingerprints changes, the Secure Enclave key stops working. The next step is `approve-command remove` then `approve-command create-key`.

## Build

`./build.sh <out directory>` compiles the Swift files with `swiftc -O`, then ad-hoc signs the executable with the hardened runtime and identifier `dev.notrecode.approve-command`. It needs no Xcode project, no packages and no app bundle.

## Tests

The tests use software P-256 and Ed25519 keys through the `RequestSigner` protocol. The shipped program only uses the Secure Enclave signer. `test/` has no XCTest dependency.

```
tmp=$(mktemp -d)
swiftc -O Prompt.swift Request.swift Machines.swift SupportFiles.swift test/test.swift -o "$tmp/test"
"$tmp/test"
rm -rf "$tmp"
```

The panel can be rendered off-screen to PNG at scale 2 without opening a window:

```
tmp=$(mktemp -d)
swiftc -O Prompt.swift Panel.swift test/render-panel.swift -o "$tmp/render-panel"
"$tmp/render-panel" <output folder>
rm -rf "$tmp"
```

## Credits

The review panel beside the system prompt, its non-activating side-by-side placement and its sectioned layout are adapted from Vouch (`hev/vouch`, MIT or Apache-2.0).
