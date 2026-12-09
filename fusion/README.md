# Fusion

Fusion is a small, dependency-free programming language that deliberately mixes
Python-like and JavaScript-like syntax. It is a tree-walking interpreter written
in Python, intended for experimentation and as a readable language
implementation.

It is not connected to mining, the chain, the dashboard or any deployment code.
Nothing in this directory moves funds or writes to a database.

## Run

```bash
python -m fusion fusion/examples/hello.fusion
python -m fusion fusion/examples/fusion_demo.fusion
python -m fusion -e 'let x = 6; print(x * 7)'
```

The CLI exits `0` on success, `1` on a syntax/runtime error, and `2` when no
source is supplied.

Run the tests with:

```bash
python -m unittest discover -s fusion/tests -v
```

## A fused syntax

Python-style and JavaScript-style spellings are both accepted:

| Python-like | JavaScript-like |
| --- | --- |
| `def f(x) { ... }` | `function f(x) { ... }` or `fn f(x) { ... }` |
| `elif` | `else if` |
| `and`, `or`, `not` | `&&`, `\|\|`, `!` |
| `null` / `nil` | `true` / `false` |
| `# comment` | `// comment` and `/* block comment */` |

Braces delimit blocks, semicolons are optional, and newlines are not
significant. `let`, `const` and `var` all declare variables; `const` cannot be
reassigned, and a name declared with `const` cannot be redeclared with `let`
in the same scope. Inner blocks can still shadow it.

```fusion
def fib(n) {
  if n < 2 { return n }
  return fib(n - 1) + fib(n - 2)
}

let values = [fib(5), fib(6), fib(7)]
let report = { title: "fib", values: values, total: sum(values) }

if report.total > 20 && report.values.length == 3 {
  print(report.title, report.values, report.total)
} else {
  print("unexpected")
}
```

## Values

- numbers: integers and floats (`42`, `3.14`, `2 ** 8`)
- strings: `"hello"`, `'hello'`, with `\n`, `\t`, `\\`, `\"`, `\'` and `\uXXXX`
- booleans: `true`, `false`
- null: `null` or `nil`
- arrays: `[1, 2, 3]`
- objects: `{ name: "Ada", scores: [7, 8] }`
- functions: declarations and anonymous `fn(x) { ... }` expressions

Arrays and objects are mutable. Strings are immutable. Negative indexes read
from the end, Python-style. Arrays and strings expose `.length`; object members
are read and written with dots (`user.name`) or brackets (`user["name"]`).

## Statements

```fusion
let x = 1
const limit = 3
x += 2

if x >= 3 {
  print("large")
} elif x == 2 {
  print("two")
} else {
  print("small")
}

while x > 0 {
  x -= 1
}

for item in [1, 2, 3] {
  if item == 2 { continue }
  print(item)
}

for key in { a: 1, b: 2 } { print(key) }
```

`break` and `continue` work in `while` and `for` loops. Blocks create their own
scope, while assigning to an existing outer variable updates that variable.
Functions are first-class and close over the environment where they were
defined.

## Built-ins

| Function | Purpose |
| --- | --- |
| `print(...)` | write values separated by spaces, followed by a newline |
| `len(value)` | length of a string, array or object |
| `range(stop)`, `range(start, stop[, step])` | list of integers |
| `str`, `int`, `float`, `bool`, `type` | value conversion / type name |
| `append(list, value)`, `pop(list[, index])` | mutate an array |
| `keys(object)`, `values(object)`, `has(container, key)` | object/collection helpers |
| `join(list[, separator])`, `split(string[, separator])` | string/list conversion |
| `upper`, `lower`, `trim` | string helpers |
| `abs`, `min`, `max`, `sum` | numeric helpers |

## Solidarity glossary

`fusion/data/solidarity.json` is the only source for the Solidarity glossary.
`contracts/Solidarity.sol` and `fusion/examples/solidarity.fusion` are generated
from it. After a change to the data file, run both steps:

```bash
python fusion/tools/generate_solidarity.py
cd contracts && npm run build:solidarity
```

The first rewrites the generated Solidity and Fusion files. The second records
the new creation and runtime hashes in `contracts/Solidarity.build.json`. The
test suite fails while the generated files or the recorded hashes do not match
the data file.

## Limits

This is an interpreter for experiments, not a production language:

- no modules, imports, classes, exceptions, generators or async
- no operator overloading or user-defined types
- no garbage-collection concerns beyond Python's own
- no line numbers on runtime errors (syntax errors do carry line/column)
- recursion depth and `range()` size are bounded only by Python
