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

To install the interpreter and the `fusion` console command from the repository
root:

```bash
python -m pip install -e .
fusion fusion/examples/hello.fusion
```

## One source, several targets

The interpreter stays dependency-free. A bytecode subset can be compiled to
the versioned FUS2 format, including `if`/`elif`/`else`, `while`, `for ... in
range(...)`, `break`, `continue`, comparisons, compound assignments, `def`
functions with `return`, `CALL`/`RET`/`CALL_INDIRECT` frames, strings and
i32-only `abs`/`min`/`max`. The polyglot emitters accept the narrower
straight-line subset below.

```bash
python -m fusion fusion/examples/polyglot.fusion --emit-bytecode build/polyglot.fbc
python -m fusion fusion/examples/polyglot.fusion --emit-polyglot build/generated
python -m fusion fusion/examples/arithmetic.fusion --emit-bytecode build/arithmetic.fbc
python -m fusion --run-bytecode build/polyglot.fbc
python -m fusion --disassemble build/polyglot.fbc
python -m fusion --verify build/polyglot.fbc
python -m fusion --hash build/polyglot.fbc
```

### FUS2 wire format

A file starts with `FUS2` (four bytes) and one version byte (currently `1`).
A little-endian uint32 line-table count follows, then that many
`(uint32 code_offset, uint32 line)` pairs, then the code section.  Code offsets
in the line table and every jump, call and function operand are relative to
the start of the code section.

Operands are signed little-endian int32 for `PUSH_I32`, jumps and calls,
unsigned little-endian uint16 for slots and string lengths, and one byte for
`CALL_INDIRECT` argument counts. Strings are UTF-8.  `STORE_U16` appends at
`len(slots)` or updates an existing slot, so a declaration inside a loop can run
again on each iteration.

Functions use frames.  `CALL target argc` pops `argc` arguments into the new
frame's slots, and `RET` restores the caller frame and pushes one return value.
`CALL_INDIRECT argc` pops an integer function reference, so `let f = add` and
`f(1, 2)` work.  A function reference is encoded as `-(code_offset + 1)`, which
keeps it distinct from ordinary integers; a non-negative target is a runtime
error.  `HALT` ends the main frame; function chunks follow it.

Limits: 4096 stack values, 256 frames, 65536 slots per frame, and 16 million
instructions per run.  The reference VM reports the source line of an error
from the line table.

Old `FUS1` files still run: they have no line table and their jump and call
operands are absolute file offsets.  This keeps pre-versioning bytecode
working while new bytecode carries functions, strings and source lines.

Every runner validates a FUS1/FUS2 file before it executes it.  Validation
checks the header and line table, instruction boundaries, jump and call targets,
function entry points, HALT/RET frame rules, stack depth and overflow, slot
order and bounds, matching stack depth and slot count at merge points, and
overlapping or falling-through functions.  `--verify` runs the same checks
without executing.  A malformed file fails before it prints anything.

The shared bytecode corpus is `fusion/tests/bytecode_corpus`.  It contains
valid and broken `.fbc` files and a `manifest.json` with the expected output or
error for each file.  Run it on every available runner with:

```bash
python fusion/tests/run_bytecode_corpus.py --runner all
```

Add `--require-all` to fail when a runner is missing.  CI builds the C++ and
.NET runners and runs the corpus on Python, Bun, C++, C# and Visual Basic.

`--emit-polyglot` writes `program.cpp`, `program.cs`, `program.vb`,
`program.rs`, `program.js`, `program.ts`, `program.py`, `program.swift`,
`program.kt`, `program.java`, `program.rb`, `program.go`, and the FUS2 binary
`program.fbc`. The emitters
only understand integer literals, integer bindings, `print` with one argument,
unary `+`/`-`, and binary `+`/`-`/`*`. They generate source; they do not
install or invoke a toolchain for each language.

### Tooling

- `--disassemble PATH` prints labelled instructions, jump targets and source lines.
- `--verify PATH` validates the header, line table, stack, slots, frames, function entry targets and control flow without running the file.
- `--hash PATH` prints the SHA-256 of the bytecode for reproducible builds.
- `fusion diff a.fbc b.fbc` compares two disassemblies and exits 1 on changes.
- `fusion pack DIR -o bundle.fusp` / `fusion unpack bundle.fusp -o DIR` move a
  directory as a zip archive with a `manifest.json`.
- `fusion bench` times the interpreter and every built runner on one workload.
- `fusion lsp` starts a small language server that publishes syntax diagnostics.
- `--repl` (or `python -m fusion` with no file on a terminal) starts an
  interactive session with persistent bindings.
- `--run-bytecode PATH --trace` prints each executed instruction.
- `--run-bytecode PATH --debug` steps interactively (`s`, `c`, `q`).
- `import "other.fusion"` inlines another file's statements; paths are relative
  to the importing file and cycles are errors.

The small native runners live in `fusion/native/`:

- `fusion/native/cpp/` — standalone C++17 runner, CMake project
- `fusion/native/managed/` — shared C# bytecode VM plus C# and Visual Basic
  entry points targeting .NET 8

The native runners and the Bun runner implement the same FUS2 contract,
including the instruction limit, and print `42` for `build/polyglot/program.fbc`
when built. The toolchains are not bundled with this repository.

```bash
g++ -std=c++17 -O2 -static -o build/fusion-bytecode-cpp.exe fusion/native/cpp/main.cpp
build/fusion-bytecode-cpp.exe build/polyglot/program.fbc

dotnet build fusion/native/managed/CSharp/Fusion.Bytecode.CSharp.csproj -c Release
dotnet fusion/native/managed/CSharp/bin/Release/net8.0/Fusion.Bytecode.CSharp.dll build/polyglot/program.fbc

dotnet build fusion/native/managed/VisualBasic/Fusion.Bytecode.VisualBasic.vbproj -c Release
dotnet fusion/native/managed/VisualBasic/bin/Release/net8.0/Fusion.Bytecode.VisualBasic.dll build/polyglot/program.fbc

bun fusion/js/fus1-vm.ts build/polyglot/program.fbc
```

`fusion/examples/quantum.fusion` is a classical state-vector simulation of a
Bell circuit. It uses only the normal Fusion interpreter and does not claim to
run on quantum hardware. `fusion/examples/green_dragon.fusion` is a
deterministic Green Dragon text-adventure demo that exercises functions,
objects, loops and string building without input or randomness.

## Bun, elliptic and optional GPT drafting

The Bun entry points do not touch the chain, wallets or any database:

```bash
bun fusion/js/elliptic-demo.ts
bun fusion/js/fus1-vm.ts build/polyglot/program.fbc
```

`elliptic-demo.ts` creates an ephemeral `secp256k1` key in memory, signs a
message, verifies it, and prints only the public key. It never writes a key.
`fus1-vm.ts` is a reference runner for the FUS2 binary emitted above.

## Toolchains

The polyglot emitters write source for C++, C#, Visual Basic, Rust,
Node/JavaScript, TypeScript, Python, Swift, Kotlin, Java, Ruby, and Go. Bun is
available here. GCC and the .NET 8
SDK were installed temporarily to verify the C++, C#, and Visual Basic runners,
then removed. The Rust, Java, Ruby, and Go files are generated source, not
tested builds.

Q, Q#, Viper, Dart, and SQL emitters were removed because their toolchains are
not available here and the project will not claim untested support for them.
Install a target's own toolchain before using any generated file; Fusion does
not bundle or install them.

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

Number literals accept ASCII digits `0-9`, Unicode superscripts
`⁰¹²³⁴⁵⁶⁷⁸⁹` and Unicode subscripts `₀₁₂₃₄₅₆₇₈₉`. Other Unicode decimal
digits, such as `١` or `१`, are rejected. One shared normalisation function
maps the accepted glyphs to ASCII for number literals, the hex prefix `0x` or
`0X` (so `⁰x²` and `₀x²` are hex), and the `int()` and `float()` builtins on
strings (so `int("⁰₀¹")` is `1` and `float("2.⁵")` is `2.5`). Identifier names
start with a Unicode letter or `_`. After that they may contain letters, `_`,
ASCII digits and the accepted superscript and subscript glyphs, as in `x²`.
Other Unicode decimal digits are rejected everywhere, including in names such
as `x١`. FUS2 bytecode still
supports only signed 32-bit integers, so decimal literals stay in the
interpreter. The glossary `DECIMALS` section is text data, not a bytecode number
type.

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
| `abs`, `min`, `max`, `sum`, `sqrt`, `floor`, `ceil` | numeric helpers |
| `slice(value, start[, end])` | substring or sub-list |

String conversion has a strict grammar. `int(string)` accepts an optional
ASCII `+` or `-` sign and one or more ASCII digits. `float(string)` accepts
the same sign, digits, an optional fraction with digits after the decimal
point, and an optional `e` or `E` exponent with an optional sign and digits.
Each form also accepts the superscript and subscript digits above. Neither
form accepts surrounding whitespace, `_`, hexadecimal text, `nan` or `inf`.
The result must be finite. An error names an unsupported digit when one is
present.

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

The glossary exports `VERSION`, `NUMBERS`, `SHAPES`, `DECIMALS` and `LEXICON`.
`NUMBERS` joins the explicit `symbol` and `value` pairs in `data.numbers`, such
as `⁰ = 0` and `¹ = 000000`. `DECIMALS` maps names such as `two point five` to
`2.5`.

The contract also has structured getters that do not need ` = ` splitting:
`numberEntries()`, `decimalEntries()`, `unitEntries()`, `shapeEntries()` and
`lexiconGroups()` return the same entries in the same order.

The number entries must contain the full sequence `⁰₀¹²³⁴⁵⁶⁷⁸⁹` in that
order. `⁰` and `₀` map to `0`; `¹` has six zeros, and each superscript through
`⁹` adds one zero. The generator rejects unknown, missing, out-of-order or
duplicate number symbols, values that do not follow this sequence or are not
digit strings, decimal values that are not finite decimal strings, and names
that are empty, padded, multi-line or contain ` = `. The file must have list
sections `numbers`, `units`, `decimals`, `shapes` and `lexicon`, a
non-negative integer `version` and a one-line `core` string. Unit entries
need exactly `name` and `value`; unit values and shapes get the same text
checks as names, and shapes must be unique. Lexicon groups must be non-empty
lists.

## Limits

This is an interpreter for experiments, not a production language:

- no classes, exceptions, generators or async
- imports are textual inlining; there are no namespaces
- no operator overloading or user-defined types
- no garbage-collection concerns beyond Python's own
- interpreter runtime errors carry no line numbers; bytecode errors do
- recursion depth and `range()` size are bounded only by Python
- bytecode supports only i32 values, UTF-8 strings, `abs`/`min`/`max`, and
  `for ... in range(...)`; arrays, objects, closures and float math stay in
  the interpreter
- there is no WebAssembly target and no self-hosting milestone yet
- the language server publishes syntax diagnostics only; completion, hover and
  go-to-definition are not implemented
- the optimizer does constant folding, dead-code elimination after
  unconditional jumps, and jump threading
