// A stand-in for the GitHub CLI for `vcs.pullRequest.refs`: answers `pr view <n> --repo <repo> --json ...` from a JSON
// state file the test owns, and records every call there. No real `gh` runs in tests (it would touch a person's GitHub
// account), and nothing here reaches the network.
//
// argv: --state <file> <gh args...>
// state: { repo, signedOut, pulls: { "<n>": <gh pr view JSON> }, calls: [[...args]] }
const fs = process.getBuiltinModule('fs')
const argv = process.argv.slice(2)
const stateFile = argv[1]
const args = argv.slice(2)
const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
state.calls.push(args)
fs.writeFileSync(stateFile, JSON.stringify(state, null, 2))
const flag = name => {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : undefined
}
const fail = text => {
  process.stderr.write(`${text}\n`)
  process.exit(1)
}

if (state.signedOut) {
  process.stderr.write('To get started with GitHub CLI, please run:  gh auth login\n')
  process.exit(4)
}
const [noun, verb, number] = args
if (noun !== 'pr' || verb !== 'view') fail(`unknown command "${args.join(' ')}" for "gh"`)
if (flag('--repo') !== state.repo) fail(`GraphQL: Could not resolve to a Repository with the name '${flag('--repo')}'. (repository)`)
const pull = state.pulls[number]
if (pull === undefined) fail(`GraphQL: Could not resolve to a PullRequest with the number of ${number}. (repository.pullRequest)`)
process.stdout.write(`${JSON.stringify(pull)}\n`)
