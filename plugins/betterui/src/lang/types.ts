/**
 * The BetterUI language as data: what the parser makes, what the evaluator answers and what an action does to a
 * card's state. Ported from `rune-betterui` `betterui/lang.js` (MIT, anak1n-twelf), reshaped as tagged data so every
 * value crosses the island boundary as JSON and a renderer tells a component, an action and a binding apart without
 * guessing from keys.
 *
 * Every type here is plain, serialisable data: no functions, no classes, no cycles.
 */

/** A JSON value: what state holds and what an operation stores. */
export type Json = null | boolean | number | string | ReadonlyArray<Json> | { readonly [key: string]: Json }

/** One parsed expression. `call` covers components (`Card(…)`), helpers (`money(…)`) and actions (`reply(…)`). */
export type Ast =
  | { readonly k: 'lit'; readonly v: null | boolean | number | string }
  /** `$name`: the card's own state. */
  | { readonly k: 'state'; readonly name: string }
  /** `@name`: state every card of the thread shares. */
  | { readonly k: 'shared'; readonly name: string }
  /** A statement's name, resolved lazily (names may be used before they are defined). */
  | { readonly k: 'ref'; readonly name: string }
  | { readonly k: 'list'; readonly items: ReadonlyArray<Ast> }
  | { readonly k: 'map'; readonly entries: ReadonlyArray<{ readonly key: string; readonly value: Ast }> }
  | { readonly k: 'get'; readonly x: Ast; readonly key: Ast }
  | { readonly k: 'not'; readonly x: Ast }
  | { readonly k: 'neg'; readonly x: Ast }
  | { readonly k: '?:'; readonly c: Ast; readonly a: Ast; readonly b: Ast }
  | { readonly k: 'bin'; readonly op: BinaryOperator; readonly l: Ast; readonly r: Ast }
  | { readonly k: 'call'; readonly name: string; readonly args: ReadonlyArray<Ast> }

export type BinaryOperator = '+' | '-' | '*' | '/' | '%' | '==' | '!=' | '<' | '>' | '<=' | '>=' | '&&' | '||'

/** `name = expr` (`let`), `$name = expr` (`state`, the card's own) or `@name = expr` (`shared` across the thread). */
export interface Statement {
  readonly name: string
  readonly kind: 'let' | 'state' | 'shared'
  readonly ast: Ast
  /** 1-based line the statement starts on, for diagnostics. */
  readonly line: number
}

/** A line the parser or evaluator left out, and why: shown by `betterui.check`, never in the card. */
export interface Diagnostic {
  readonly line: number
  readonly message: string
}

/** A parsed program. Broken statements are left out (and named in `diagnostics`); the rest still renders. */
export interface Program {
  readonly statements: ReadonlyArray<Statement>
  /** `Card(…, {id: "trip"})`'s literal id, read statically; `null` when the program names none. */
  readonly cardId: string | null
  readonly diagnostics: ReadonlyArray<Diagnostic>
}

/** A component call, evaluated: `Card("Title", [a, b])` → `{ _tag: 'Component', name: 'Card', args: [...] }`. */
export interface ComponentValue {
  readonly _tag: 'Component'
  /** The name as written, aliases included; the registry resolves aliases (`Callout` → `Notice`). */
  readonly name: string
  readonly args: ReadonlyArray<Value>
}

/** An action kept unevaluated (`reply("…")`, `set($x, 1)`, `seq(a, b)`): it runs only when a person presses. */
export interface ActionValue {
  readonly _tag: 'Action'
  readonly ast: Extract<Ast, { readonly k: 'call' }>
}

/** A `$var` / `@var` passed to a component: the input reads `value` and writes through the binding. */
export interface BindingValue {
  readonly _tag: 'Binding'
  readonly name: string
  readonly scope: 'card' | 'shared'
  readonly value: Json
}

/**
 * What an expression evaluates to. Maps are plain records; the key `_tag` is reserved (the evaluator drops it from a
 * map literal), so a record with `_tag` is always one of the three tagged values above.
 */
export type Value = null | boolean | number | string | ReadonlyArray<Value> | ComponentValue | ActionValue | BindingValue | { readonly [key: string]: Value }

/** One scope's variables: the current values and the values each declaration started at (what `reset()` restores). */
export interface Scope {
  readonly vars: { readonly [name: string]: Json }
  readonly initials: { readonly [name: string]: Json }
}

export const emptyScope: Scope = { vars: {}, initials: {} }

/** The state a card evaluates against: its own `$` scope and the thread's shared `@` scope. */
export interface ProgramState {
  readonly card: Scope
  readonly shared: Scope
}

/** A program evaluated against a state. */
export interface Evaluation {
  /** The value of `root`; `null` when the program has no `root` or it failed. */
  readonly root: Value
  /** The state after declarations ran: a new `$x = 1` / `@y = 2` takes its initial value; existing values are kept. */
  readonly state: ProgramState
  readonly diagnostics: ReadonlyArray<Diagnostic>
}

/** What a press asks the host to do besides changing state. */
export type ActionEffect =
  /** Send `text` as the person's next message. `once` locks the card after it; `multi` keeps it open. */
  | { readonly _tag: 'Reply'; readonly text: string; readonly mode: 'once' | 'multi' }
  | { readonly _tag: 'Copy'; readonly text: string }
  /** `open(url)`: the host copies the URL (nothing opens a browser from a card). */
  | { readonly _tag: 'Open'; readonly url: string }
  /** `reset()` with no arguments: also unlocks an answered card. */
  | { readonly _tag: 'Unlock' }

/** An action run: the next state and the effects, in order. */
export interface ActionOutcome {
  readonly state: ProgramState
  readonly effects: ReadonlyArray<ActionEffect>
}
