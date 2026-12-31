import { Effect } from 'effect'
import { Output } from '../output.ts'

const shells = ['bash', 'zsh', 'fish'] as const
type Shell = (typeof shells)[number]

/**
 * Thin shims: the shell passes the words after `notre` (the last one is the word being completed) and prints what
 * `notre __complete` answers. Nothing is generated ahead of time, so a plugin's operation or a new thread id is
 * completable as soon as it exists.
 */
const scripts = {
  bash: `# notre completion for bash. Install: notre completions bash > ~/.local/share/bash-completion/completions/notre
_notre_complete() {
  local IFS=$'\\n'
  local words=("\${COMP_WORDS[@]:1:COMP_CWORD}")
  COMPREPLY=($(notre __complete -- "\${words[@]}" 2>/dev/null))
}
complete -o default -F _notre_complete notre
`,
  zsh: `#compdef notre
# notre completion for zsh. Install: notre completions zsh > "\${fpath[1]}/_notre" (or any folder on fpath)
_notre() {
  local -a candidates
  candidates=("\${(@f)$(notre __complete -- "\${(@)words[2,CURRENT]}" 2>/dev/null)}")
  if (( \${#candidates} )) && [[ -n "\${candidates[1]}" ]]; then
    compadd -Q -- "\${candidates[@]}"
  else
    _files
  fi
}
if [[ "\${funcstack[1]}" = "_notre" ]]; then
  _notre "$@"
else
  compdef _notre notre
fi
`,
  fish: `# notre completion for fish. Install: notre completions fish > ~/.config/fish/completions/notre.fish
function __notre_complete
  set -l words (commandline -opc)
  set -e words[1]
  notre __complete -- $words (commandline -ct) 2>/dev/null
end
complete -c notre -f -a '(__notre_complete)'
`,
} satisfies Readonly<Record<Shell, string>>

export const printScript = (shell: Shell) => Effect.flatMap(Output, out => out.write(scripts[shell]))
