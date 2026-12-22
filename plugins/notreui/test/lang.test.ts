import { assert, describe, it } from '@effect/vitest'
import { runAction } from '../src/lang/actions.ts'
import { Coerce } from '../src/lang/coerce.ts'
import { evaluateProgram } from '../src/lang/evaluate.ts'
import { maxProgramLength, parseProgram } from '../src/lang/parse.ts'
import { upstreamPrograms } from './upstream-programs.ts'
import { type ActionValue, type ComponentValue, emptyScope, type Program, type ProgramState, type Value } from '../src/lang/types.ts'

const { isAction, isBinding, isComponent, isRecord, list } = Coerce

/** The port of `rune-betterui` `lang.js` and its actions: helpers, precedence, state, actions and diagnostics. */

const empty: ProgramState = { card: emptyScope, shared: emptyScope }

/** The value of an expression, as `root`. */
const value = (expression: string, state: ProgramState = empty): Value => evaluateProgram(parseProgram(`root = ${expression}`), state).root

/** Narrows a value the test expects to be a component, an action or a map; a wrong shape fails the test. */
const component = (v: Value | undefined): ComponentValue => {
  if (isComponent(v)) return v
  throw new Error(`expected a component, got ${JSON.stringify(v)}`)
}
const action = (v: Value | undefined): ActionValue => {
  if (isAction(v)) return v
  throw new Error(`expected an action, got ${JSON.stringify(v)}`)
}
const record = (v: Value | undefined): { readonly [key: string]: Value } => {
  if (isRecord(v)) return v
  throw new Error(`expected a map, got ${JSON.stringify(v)}`)
}

const messages = (source: string): ReadonlyArray<string> => evaluateProgram(parseProgram(source), empty).diagnostics.map(d => `${d.line}: ${d.message}`)

/** A program whose `root` is a map of actions, and a way to press one of them. */
const actionsOf = (source: string) => {
  const program: Program = parseProgram(source)
  const press = (state: ProgramState, key: string) => {
    return runAction(program, state, action(record(evaluateProgram(program, state).root)[key]))
  }
  return { program, start: evaluateProgram(program, empty).state, press }
}

describe('program size', () => {
  it('refuses a program over the limit with one diagnostic, and runs one at it', () => {
    const line = 'root = Text("hi")\n'
    const atLimit = line + ' '.repeat(maxProgramLength - line.length)
    assert.strictEqual(parseProgram(atLimit).statements.length, 1)
    const over = parseProgram(atLimit + 'x')
    assert.strictEqual(over.statements.length, 0)
    assert.match(over.diagnostics[0]?.message ?? '', /over the 40000 limit/u)
  })
})

describe('helpers', () => {
  it('formats money, compact numbers and percentages like upstream', () => {
    assert.strictEqual(value('money(48210)'), '$48,210')
    assert.strictEqual(value('money(1240, "€")'), '€1,240')
    assert.strictEqual(value('money(12.5, "€")'), '€12.50')
    assert.strictEqual(value('money(1234.5, "EUR")'), '1,235 EUR')
    assert.strictEqual(value('money(-30, "€")'), '-€30')
    assert.strictEqual(value('compact(950)'), '950')
    assert.strictEqual(value('compact(12400)'), '12.4K')
    assert.strictEqual(value('compact(2500000)'), '2.5M')
    assert.strictEqual(value('compact(-3000000000)'), '-3B')
    assert.strictEqual(value('pct(12.345)'), '12.3%')
  })

  it('rounds numbers', () => {
    assert.strictEqual(value('round(3.14159, 2)'), 3.14)
    assert.strictEqual(value('round(2.5)'), 3)
    assert.strictEqual(value('round(1.23456789, 9)'), 1.234568)
    assert.strictEqual(value('fixed(3.14159)'), '3.14')
    assert.strictEqual(value('fixed(2, 0)'), '2')
    assert.strictEqual(value('floor(2.7)'), 2)
    assert.strictEqual(value('ceil(2.1)'), 3)
    assert.strictEqual(value('abs(-4)'), 4)
    assert.strictEqual(value('num("1.240,50")'), 1240.5)
    assert.strictEqual(value('num("12,5")'), 12.5)
    assert.strictEqual(value('num("1,240.50")'), 1240.5)
    assert.strictEqual(value('num("1,240")'), 1240)
    assert.strictEqual(value('num("nope")'), 0)
  })

  it('aggregates a list or the arguments themselves', () => {
    assert.strictEqual(value('sum([1, 2, 3])'), 6)
    assert.strictEqual(value('sum(1, 2)'), 3)
    assert.strictEqual(value('sum([{value: 2}, {value: "3"}])'), 5)
    assert.strictEqual(value('avg([2, 4])'), 3)
    assert.strictEqual(value('avg([])'), 0)
    assert.strictEqual(value('min([3, 1, 2])'), 1)
    assert.strictEqual(value('max(3, 9)'), 9)
    assert.strictEqual(value('len([1, 2])'), 2)
    assert.strictEqual(value('len("abc")'), 3)
    assert.strictEqual(value('count([true, false, 1, 0])'), 2)
    assert.strictEqual(value('count(["a", "b", "a"], "a")'), 2)
    assert.strictEqual(value('count([1, "1", 2], 1)'), 2)
  })

  it('handles text', () => {
    assert.strictEqual(value('join(["a", "b"])'), 'a, b')
    assert.strictEqual(value('join([1, 2.5], " + ")'), '1 + 2.5')
    assert.strictEqual(value('upper("ab")'), 'AB')
    assert.strictEqual(value('lower("AB")'), 'ab')
    assert.strictEqual(value('contains(["a", "b"], "b")'), true)
    assert.strictEqual(value('contains(["1"], 1)'), false)
    assert.strictEqual(value('contains("hello", "ell")'), true)
    assert.strictEqual(value('str(1.5)'), '1.5')
    assert.strictEqual(value('str(1 / 3)'), '0.33')
    assert.strictEqual(value('str([1, 2])'), '1, 2')
    assert.strictEqual(value('str(null)'), '')
    assert.strictEqual(value('plural(1, "item")'), 'item')
    assert.strictEqual(value('plural(2, "item")'), 'items')
    assert.strictEqual(value('plural(3, "person", "people")'), 'people')
  })

  it('reads maps and lists', () => {
    assert.strictEqual(value('pick({a: 1}, "a")'), 1)
    assert.strictEqual(value('pick({a: 1}, "b")'), null)
    assert.strictEqual(value('pick({a: 1}, "constructor")'), null)
    assert.strictEqual(value('pick([5, 6], 1)'), 6)
    assert.deepStrictEqual(value('keys({a: 1, b: 2})'), ['a', 'b'])
    assert.deepStrictEqual(value('keys([1])'), [])
    assert.deepStrictEqual(value('filter([0, 1, "", null, "x", false])'), [1, 'x'])
    assert.deepStrictEqual(value('range(3)'), [0, 1, 2])
    assert.strictEqual(list(value('range(500)')).length, 200)
    assert.deepStrictEqual(value('range(-1)'), [])
    assert.deepStrictEqual(value('checked(["a", "b", "c"], [true, false, 1])'), ['a', 'c'])
  })
})

describe('expressions', () => {
  it('follows upstream precedence', () => {
    assert.strictEqual(value('1 + 2 * 3'), 7)
    assert.strictEqual(value('(1 + 2) * 3'), 9)
    assert.strictEqual(value('-2 * 3'), -6)
    assert.strictEqual(value('10 - 4 - 3'), 3)
    assert.strictEqual(value('10 % 4'), 2)
    assert.strictEqual(value('1 < 2 == true'), true)
    assert.strictEqual(value('true || false && false'), true)
    assert.strictEqual(value('!false && false'), false)
    assert.strictEqual(value('!(1 > 2)'), true)
    assert.strictEqual(value('0 ? 1 : 2 > 1 ? "yes" : "no"'), 'yes')
    assert.strictEqual(value('1 + 1 == 2 ? "ok" : "ko"'), 'ok')
  })

  it('concatenates text and coerces numbers', () => {
    assert.strictEqual(value('"a" + 1 + 2'), 'a12')
    assert.strictEqual(value('1 + 2 + "a"'), '3a')
    assert.strictEqual(value('"2" * "3"'), 6)
    assert.strictEqual(value('1 / 0'), 0)
    assert.strictEqual(value('5 % 0'), 0)
    assert.strictEqual(value('-"4"'), -4)
  })

  it('compares loosely, like JavaScript', () => {
    assert.strictEqual(value('"1" == 1'), true)
    assert.strictEqual(value('true == 1'), true)
    assert.strictEqual(value('null == 0'), false)
    assert.strictEqual(value('null != null'), false)
    assert.strictEqual(value('"b" > "a"'), true)
    assert.strictEqual(value('"10" < 9'), false)
    assert.strictEqual(value('2 >= 2 && 1 <= 0'), false)
  })

  it('returns operands from && and ||', () => {
    assert.strictEqual(value('0 || "x"'), 'x')
    assert.strictEqual(value('null && 1'), null)
    assert.strictEqual(value('"a" && "b"'), 'b')
  })

  it('reads members and indexes, negative ones from the end', () => {
    assert.strictEqual(value('{a: {b: 5}}.a.b'), 5)
    assert.strictEqual(value('{a: 1}["a"]'), 1)
    assert.strictEqual(value('[1, 2, 3][-1]'), 3)
    assert.strictEqual(value('[1, 2, 3][9]'), null)
    assert.strictEqual(value('"abc".length'), null)
    assert.deepStrictEqual(value('{"x y": 1, 2: true, _tag: "no",}'), { 'x y': 1, 2: true })
    assert.deepStrictEqual(value('[1, "two", true, null, .5, 1_000,]'), [1, 'two', true, null, 0.5, 1000])
  })

  it('reads strings with every quote and escape', () => {
    assert.strictEqual(value(String.raw`"a\"b" + 'c' + ${'`'}d${'`'} + "\n\t\\"`), 'a"bcd\n\t\\')
  })

  it('resolves names defined further down', () => {
    const { root } = evaluateProgram(parseProgram('root = Card(title, [body])\nbody = Text(title + "!")\ntitle = "Hi"'), empty)
    assert.deepStrictEqual(root, { _tag: 'Component', name: 'Card', args: ['Hi', [{ _tag: 'Component', name: 'Text', args: ['Hi!'] }]] })
  })

  it('makes components of capitalised calls and unknown names, actions of action calls', () => {
    const card = component(value('Card("T", [Nope(1)], {x: set($a, 1)})'))
    assert.deepStrictEqual(card.args[1], [{ _tag: 'Component', name: 'Nope', args: [1] }])
    assert.isTrue(isAction(record(card.args[2])['x']))
  })

  it('passes a bare $x or @x argument of a component as a binding with its current value', () => {
    const program = parseProgram('$name = "Ada"\n@team = ["a"]\nroot = Card([Input("Name", $name), MultiSelect("Team", ["a", "b"], @team)], [$name])')
    const { root } = evaluateProgram(program, empty)
    const card = component(root)
    const [input, multi] = list(card.args[0]).map(component)
    assert.deepStrictEqual(input?.args[1], { _tag: 'Binding', name: 'name', scope: 'card', value: 'Ada' })
    assert.deepStrictEqual(multi?.args[2], { _tag: 'Binding', name: 'team', scope: 'shared', value: ['a'] })
    assert.isTrue(isBinding(input?.args[1]))
    assert.deepStrictEqual(card.args[1], ['Ada'], 'a $x inside a list is its value')
  })

  it('reads the card id from a literal id in a Card map', () => {
    assert.strictEqual(parseProgram('root = Card("T", [], {id: "trip"})').cardId, 'trip')
    assert.strictEqual(parseProgram('root = Surface({id: 7})').cardId, '7')
    assert.strictEqual(parseProgram('root = Card("T", [], {id: name})\nname = "x"').cardId, null)
    assert.strictEqual(parseProgram('root = Card("T", [])').cardId, null)
  })
})

describe('state', () => {
  const source = '$n = 1\n@who = "Ada"\nroot = Text(str($n) + " " + @who)'

  it('declares $ and @ state with their initial values', () => {
    const { state, root } = evaluateProgram(parseProgram(source), empty)
    assert.deepStrictEqual(state.card, { vars: { n: 1 }, initials: { n: 1 } })
    assert.deepStrictEqual(state.shared, { vars: { who: 'Ada' }, initials: { who: 'Ada' } })
    assert.deepStrictEqual(root, { _tag: 'Component', name: 'Text', args: ['1 Ada'] })
  })

  it('keeps the person`s values and the first initials across re-evaluation', () => {
    const changed: ProgramState = { card: { vars: { n: 7 }, initials: { n: 1 } }, shared: emptyScope }
    const again = evaluateProgram(parseProgram('$n = 100\n$fresh = [1]\nroot = Text(str($n))'), changed)
    assert.deepStrictEqual(again.state.card, { vars: { n: 7, fresh: [1] }, initials: { n: 1, fresh: [1] } })
    assert.deepStrictEqual(again.root, { _tag: 'Component', name: 'Text', args: ['7'] })
  })

  it('starts an undeclared Stepper value at its minimum, so the reply sends what the card shows', () => {
    const { program, start, press } = actionsOf(
      'root = {go: Stepper("Seats", $n, 1, 8), send: reply("Seats: " + $n), opts: Stepper("Kids", $k, {min: 2}), free: Stepper("Any", $a)}',
    )
    const root = record(evaluateProgram(program, start).root)
    assert.deepStrictEqual(component(root['go']).args[1], { _tag: 'Binding', name: 'n', scope: 'card', value: 1 })
    assert.deepStrictEqual(component(root['opts']).args[1], { _tag: 'Binding', name: 'k', scope: 'card', value: 2 })
    assert.deepStrictEqual(component(root['free']).args[1], { _tag: 'Binding', name: 'a', scope: 'card', value: null }, 'no minimum: left unset')
    assert.deepStrictEqual(press(start, 'send').effects, [{ _tag: 'Reply', text: 'Seats: 1', mode: 'once' }])
    const moved: ProgramState = { card: { vars: { n: 5 }, initials: {} }, shared: emptyScope }
    assert.deepStrictEqual(press(moved, 'send').effects, [{ _tag: 'Reply', text: 'Seats: 5', mode: 'once' }], 'a value the person set is kept')
  })

  it('lets the first card to declare a shared name win', () => {
    const thread: ProgramState = { card: emptyScope, shared: { vars: { who: 'Grace' }, initials: {} } }
    const { state, root } = evaluateProgram(parseProgram(source), thread)
    assert.deepStrictEqual(state.shared, { vars: { who: 'Grace' }, initials: { who: 'Grace' } })
    assert.deepStrictEqual(root, { _tag: 'Component', name: 'Text', args: ['1 Grace'] })
  })

  it('keeps card and shared scopes apart even under one name', () => {
    const { state } = evaluateProgram(parseProgram('$x = "card"\n@x = "thread"\nroot = Text($x + @x)'), empty)
    assert.strictEqual(state.card.vars['x'], 'card')
    assert.strictEqual(state.shared.vars['x'], 'thread')
  })

  it('lets a name read state declared after it', () => {
    const { root } = evaluateProgram(parseProgram('$a = double\ndouble = $b * 2\n$b = 4\nroot = Text(str(double))'), empty)
    assert.deepStrictEqual(root, { _tag: 'Component', name: 'Text', args: ['8'] })
  })
})

describe('actions', () => {
  const source = [
    '$n = 1',
    '$on = false',
    '$tags = ["a"]',
    '@who = "Ada"',
    'root = {',
    '  inc: set($n, $n + 1),',
    '  name: set(@who, "Grace"),',
    '  flip: toggle($on),',
    '  add: push($tags, "b"),',
    '  tag: toggleIn($tags, "a"),',
    '  drop: remove($tags, "a"),',
    '  undo: reset($n),',
    '  undoWho: reset(@who),',
    '  all: reset(),',
    '  ask: reply("n is " + $n),',
    '  more: reply("again", "multi"),',
    '  blank: reply("   "),',
    '  web: open("https://example.org"),',
    '  bad: open("javascript:alert(1)"),',
    '  clip: copy("code " + @who),',
    '  steps: seq(set($n, 5), reply("now " + $n), copy(str($n * 2))),',
    '  named: seq(go),',
    '}',
    'go = set($n, 42)',
  ].join('\n')

  it('writes card and shared state', () => {
    const { start, press } = actionsOf(source)
    assert.strictEqual(press(start, 'inc').state.card.vars['n'], 2)
    assert.strictEqual(press(press(start, 'inc').state, 'inc').state.card.vars['n'], 3)
    const named = press(start, 'name')
    assert.strictEqual(named.state.shared.vars['who'], 'Grace')
    assert.deepStrictEqual(named.state.card, start.card)
    assert.deepStrictEqual(named.effects, [])
  })

  it('toggles, pushes, toggles in and removes', () => {
    const { start, press } = actionsOf(source)
    assert.strictEqual(press(start, 'flip').state.card.vars['on'], true)
    assert.strictEqual(press(press(start, 'flip').state, 'flip').state.card.vars['on'], false)
    assert.deepStrictEqual(press(start, 'add').state.card.vars['tags'], ['a', 'b'])
    const out = press(start, 'tag').state
    assert.deepStrictEqual(out.card.vars['tags'], [])
    assert.deepStrictEqual(press(out, 'tag').state.card.vars['tags'], ['a'])
    assert.deepStrictEqual(press(press(start, 'add').state, 'drop').state.card.vars['tags'], ['b'])
  })

  it('resets one name, or everything and unlocks the card', () => {
    const { start, press } = actionsOf(source)
    const changed = press(press(press(start, 'inc').state, 'name').state, 'add').state
    const one = press(changed, 'undo')
    assert.strictEqual(one.state.card.vars['n'], 1)
    assert.deepStrictEqual(one.state.card.vars['tags'], ['a', 'b'])
    assert.deepStrictEqual(one.effects, [])
    assert.strictEqual(press(changed, 'undoWho').state.shared.vars['who'], 'Ada')
    const all = press(changed, 'all')
    assert.deepStrictEqual(all.state.card.vars, start.card.vars)
    assert.strictEqual(all.state.shared.vars['who'], 'Ada')
    assert.deepStrictEqual(all.effects, [{ _tag: 'Unlock' }])
  })

  it('replies once by default, or multi', () => {
    const { start, press } = actionsOf(source)
    assert.deepStrictEqual(press(start, 'ask').effects, [{ _tag: 'Reply', text: 'n is 1', mode: 'once' }])
    assert.deepStrictEqual(press(start, 'more').effects, [{ _tag: 'Reply', text: 'again', mode: 'multi' }])
    assert.deepStrictEqual(press(start, 'blank').effects, [])
  })

  it('opens only web links and copies text', () => {
    const { start, press } = actionsOf(source)
    assert.deepStrictEqual(press(start, 'web').effects, [{ _tag: 'Open', url: 'https://example.org' }])
    assert.deepStrictEqual(press(start, 'bad').effects, [])
    assert.deepStrictEqual(press(start, 'clip').effects, [{ _tag: 'Copy', text: 'code Ada' }])
  })

  it('runs seq in order, each step seeing the previous one', () => {
    const { start, press } = actionsOf(source)
    const out = press(start, 'steps')
    assert.strictEqual(out.state.card.vars['n'], 5)
    assert.deepStrictEqual(out.effects, [
      { _tag: 'Reply', text: 'now 5', mode: 'once' },
      { _tag: 'Copy', text: '10' },
    ])
    assert.strictEqual(press(start, 'named').state.card.vars['n'], 42)
  })

  it('ignores an action whose target is not state', () => {
    const program = parseProgram('x = 1\nroot = set(x, 2)')
    const { root, state } = evaluateProgram(program, empty)
    const out = runAction(program, state, action(root))
    assert.deepStrictEqual(out, { state, effects: [] })
  })
})

describe('diagnostics', () => {
  it('leaves out bad lines with their line numbers, and the rest still renders', () => {
    const source = [
      '// a comment',
      '# a heading',
      'root = Card("T", [a, b])',
      'a = 1 +',
      'oops',
      'b = [',
      '  1,',
      '  2 // two',
      ']',
      'c = "open',
      'd = 1 ~ 2',
    ].join('\n')
    const program = parseProgram(source)
    assert.deepStrictEqual(
      program.statements.map(s => [s.name, s.line]),
      [
        ['root', 3],
        ['b', 6],
      ],
    )
    assert.deepStrictEqual(
      program.diagnostics.map(d => d.line),
      [4, 5, 10],
    )
    assert.deepStrictEqual(messages(source), [
      '4: a: unexpected the end of the statement',
      '5: not a statement: write name = expression, $name = expression or @name = expression',
      '10: unfinished statement: a bracket or a string is still open',
      '3: unknown name a',
    ])
    const { root } = evaluateProgram(program, empty)
    assert.deepStrictEqual(root, { _tag: 'Component', name: 'Card', args: ['T', [null, [1, 2]]] })
  })

  it('reports an unexpected character', () => {
    assert.deepStrictEqual(messages('root = 1 ~ 2'), ['1: root: unexpected character ~'])
  })

  it('reports cycles on every line involved and leaves those names out', () => {
    const source = 'root = Card([Text(a), Text(ok)])\na = b\nb = c + 1\nc = a\nok = "fine"\nself = self + 1'
    const { root, diagnostics } = evaluateProgram(parseProgram(source), empty)
    assert.deepStrictEqual(
      diagnostics.map(d => `${d.line}: ${d.message}`),
      ['2: cycle: a → b → c → a', '3: cycle: a → b → c → a', '4: cycle: a → b → c → a', '6: cycle: self → self'],
    )
    assert.deepStrictEqual(root, {
      _tag: 'Component',
      name: 'Card',
      args: [
        [
          { _tag: 'Component', name: 'Text', args: [null] },
          { _tag: 'Component', name: 'Text', args: ['fine'] },
        ],
      ],
    })
  })

  it('names unknown helpers and state read without its $', () => {
    assert.deepStrictEqual(messages('$n = 1\nroot = Card([text("x"), Text(str(n))])'), [
      '2: unknown helper text: it draws nothing',
      '2: n is card state: write $n',
    ])
  })

  it('reports a program with no root', () => {
    assert.deepStrictEqual(messages('a = 1'), ['1: no root statement: the card draws nothing'])
    assert.deepStrictEqual(messages(''), [])
  })

  it('never throws on garbage', () => {
    for (const source of ['root = ((((', '= 1', 'root = {a 1}', 'root = .', 'root = @', '$ = 1', 'root = [1,,2]', 'root = a.1']) {
      const { root, diagnostics } = evaluateProgram(parseProgram(source), empty)
      assert.isNotEmpty(diagnostics, source)
      assert.isFalse(isComponent(root))
    }
  })
})

describe('upstream sample programs', () => {
  const programs = Object.entries(upstreamPrograms)

  it('has the 52 upstream programs', () => {
    assert.strictEqual(programs.length, 52)
  })

  for (const [name, source] of programs) {
    it(`${name} parses and evaluates to a component with no diagnostics`, () => {
      const program = parseProgram(source)
      assert.deepStrictEqual(program.diagnostics, [])
      const evaluation = evaluateProgram(program, empty)
      assert.deepStrictEqual(evaluation.diagnostics, [])
      assert.isTrue(isComponent(evaluation.root))
    })
  }

  it('keeps the card ids upstream reads', () => {
    assert.strictEqual(parseProgram(upstreamPrograms['w2-1-viaje']).cardId, 'w2-viaje')
    assert.strictEqual(parseProgram(upstreamPrograms['w2-2-pago']).cardId, 'w2-pago')
  })

  it('presses through the shared trip card', () => {
    const program = parseProgram(upstreamPrograms['w2-1-viaje'])
    let state = evaluateProgram(program, empty).state
    const buttons = () => {
      const card = component(evaluateProgram(program, state).root)
      const actions = component(list(card.args[2])[2])
      return list(actions.args[0]).map(b => action(component(b).args[1]))
    }
    const [addMuseum, removeMuseum, onePlus, , addView, reply] = buttons()
    for (const press of [removeMuseum, addMuseum, addView, onePlus]) state = runAction(program, state, action(press)).state
    assert.deepStrictEqual(state.shared.vars['favoritos'], ['Museo', 'Mirador'])
    assert.deepStrictEqual(runAction(program, state, action(buttons()[5])).effects, [{ _tag: 'Reply', text: 'Viaje a Lisboa con 3 personas', mode: 'multi' }])
    assert.isTrue(isAction(reply))
  })
})
