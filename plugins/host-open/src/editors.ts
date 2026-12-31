import { Schema } from 'effect'

/**
 * The editors notrecode can open a thread's folder in, as data (ported from t3code's `packages/contracts/src/editor.ts`,
 * MIT: the table, the launch styles and their argument shapes; WSL/PowerShell paths, Kiro/Trae/Antigravity rows and the
 * remote URL schemes are left out). One table so `machine.editors` lists what `machine.open` can start, in one order.
 *
 * `launchStyle` is how the CLI takes a file and a position: `goto` is VS Code's `-g path:line` (Cursor, Windsurf,
 * VSCodium, Sublime), `direct-path` is `path:line` (Zed), and `line-column` is JetBrains' `--line N path`. A folder target
 * carries no position, so every style reduces to the path.
 */

const editorIdList = [
  'vscode',
  'vscode-insiders',
  'cursor',
  'windsurf',
  'vscodium',
  'zed',
  'idea',
  'webstorm',
  'pycharm',
  'goland',
  'rustrover',
  'clion',
  'fleet',
  'sublime',
  'file-manager',
] as const

export const EditorId = Schema.Literals(editorIdList)
export type EditorId = typeof EditorId.Type

type EditorLaunchStyle = 'goto' | 'direct-path' | 'line-column'

/** One row of the table: what the editor is called, how its CLI is found and how it is told which file to open. */
export interface EditorDefinition {
  readonly id: EditorId
  readonly label: string
  /** `editor`: a program this table starts. `file-manager`: the platform's own folder opener. */
  readonly kind: 'editor' | 'file-manager'
  /** CLI program names tried on `PATH`, in order. Empty for the file manager. */
  readonly commands: ReadonlyArray<string>
  readonly launchStyle: EditorLaunchStyle
  /** Passed before the target. Cursor's `--classic` opens the IDE even while its Agents Window is active. */
  readonly baseArgs?: ReadonlyArray<string>
  /** macOS: the app bundle to look for under each applications directory, and the CLI paths inside it. */
  readonly macApp?: { readonly name: string; readonly binaries: ReadonlyArray<string> }
  /** macOS: the launcher JetBrains Toolbox writes under `~/Library/Application Support/JetBrains/Toolbox/scripts`. */
  readonly toolboxScript?: string
}

const vscodeBundle = (name: string, cli: string) => ({ name, binaries: [`Contents/Resources/app/bin/${cli}`] })

export const editors: ReadonlyArray<EditorDefinition> = [
  {
    id: 'vscode',
    label: 'VS Code',
    kind: 'editor',
    commands: ['code'],
    launchStyle: 'goto',
    macApp: vscodeBundle('Visual Studio Code.app', 'code'),
  },
  {
    id: 'vscode-insiders',
    label: 'VS Code Insiders',
    kind: 'editor',
    commands: ['code-insiders'],
    launchStyle: 'goto',
    macApp: vscodeBundle('Visual Studio Code - Insiders.app', 'code-insiders'),
  },
  {
    id: 'cursor',
    label: 'Cursor',
    kind: 'editor',
    commands: ['cursor'],
    baseArgs: ['--classic'],
    launchStyle: 'goto',
    macApp: vscodeBundle('Cursor.app', 'cursor'),
  },
  {
    id: 'windsurf',
    label: 'Windsurf',
    kind: 'editor',
    commands: ['windsurf'],
    launchStyle: 'goto',
    macApp: vscodeBundle('Windsurf.app', 'windsurf'),
  },
  {
    id: 'vscodium',
    label: 'VSCodium',
    kind: 'editor',
    commands: ['codium'],
    launchStyle: 'goto',
    macApp: vscodeBundle('VSCodium.app', 'codium'),
  },
  {
    id: 'zed',
    label: 'Zed',
    kind: 'editor',
    commands: ['zed', 'zeditor'],
    launchStyle: 'direct-path',
    // Zed's CLI ships inside the bundle, not on PATH, when the app was dragged into Applications.
    macApp: { name: 'Zed.app', binaries: ['Contents/MacOS/cli'] },
  },
  { id: 'idea', label: 'IntelliJ IDEA', kind: 'editor', commands: ['idea'], launchStyle: 'line-column', toolboxScript: 'idea' },
  { id: 'webstorm', label: 'WebStorm', kind: 'editor', commands: ['webstorm'], launchStyle: 'line-column', toolboxScript: 'webstorm' },
  { id: 'pycharm', label: 'PyCharm', kind: 'editor', commands: ['pycharm'], launchStyle: 'line-column', toolboxScript: 'pycharm' },
  { id: 'goland', label: 'GoLand', kind: 'editor', commands: ['goland'], launchStyle: 'line-column', toolboxScript: 'goland' },
  { id: 'rustrover', label: 'RustRover', kind: 'editor', commands: ['rustrover'], launchStyle: 'line-column', toolboxScript: 'rustrover' },
  { id: 'clion', label: 'CLion', kind: 'editor', commands: ['clion'], launchStyle: 'line-column', toolboxScript: 'clion' },
  { id: 'fleet', label: 'Fleet', kind: 'editor', commands: ['fleet'], launchStyle: 'line-column', toolboxScript: 'fleet' },
  {
    id: 'sublime',
    label: 'Sublime Text',
    kind: 'editor',
    commands: ['subl'],
    launchStyle: 'goto',
    macApp: { name: 'Sublime Text.app', binaries: ['Contents/SharedSupport/bin/subl'] },
  },
  // Last: it opens the folder itself, so it is the fallback entry of the menu rather than an editor.
  { id: 'file-manager', label: 'File manager', kind: 'file-manager', commands: [], launchStyle: 'direct-path' },
]

export const editorById = (id: EditorId): EditorDefinition | undefined => editors.find(editor => editor.id === id)

export const editorLabels = (ids: ReadonlyArray<EditorId>): string => ids.map(id => editorById(id)?.label ?? id).join(', ')
