"""Emit a tiny Fusion subset as source for several languages.

This is deliberately much smaller than the tree-walking interpreter: it accepts
only integer bindings and ``print`` calls built from literals, ``+``, ``-`` and
``*``.  The point is to show that one parsed Fusion program can be projected
into several languages (and into the FUS2 bytecode) without a toolchain for each
target being installed.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

from . import ast_nodes as ast
from .bytecode import I32_MAX, I32_MIN, compile_source as compile_bytecode
from .errors import FusionError
from .lexer import Lexer
from .parser import Parser

LANGUAGES = {
    "cpp": "program.cpp",
    "cs": "program.cs",
    "vb": "program.vb",
    "rust": "program.rs",
    "js": "program.js",
    "ts": "program.ts",
    "python": "program.py",
    "swift": "program.swift",
    "kotlin": "program.kt",
    "java": "program.java",
    "ruby": "program.rb",
    "go": "program.go",
}


class PolyglotError(FusionError):
    """The source is outside the subset this emitter understands."""


@dataclass(frozen=True)
class Binding:
    name: str
    expression: ast.Expr


@dataclass(frozen=True)
class Print:
    expression: ast.Expr


Statement = Binding | Print


def compile_source(source: str) -> list[Statement]:
    """Parse and validate a program without writing anything."""
    try:
        program = Parser(Lexer(source).tokenize()).parse()
    except RecursionError as exc:
        raise PolyglotError("source is too deeply nested") from exc

    statements: list[Statement] = []
    names: set[str] = set()

    for node in program.body:
        if isinstance(node, ast.Let):
            if node.name in names:
                raise PolyglotError(f"duplicate binding {node.name!r}")
            if node.name == "print":
                raise PolyglotError("the print built-in cannot be shadowed")
            if node.value is None:
                raise PolyglotError(f"binding {node.name!r} needs an initializer")
            _check_expression(node.value, names)
            names.add(node.name)
            statements.append(Binding(node.name, node.value))
            continue

        if isinstance(node, ast.ExprStmt) and isinstance(node.expr, ast.Call):
            call = node.expr
            if isinstance(call.callee, ast.Identifier) and call.callee.name == "print":
                if len(call.args) != 1:
                    raise PolyglotError("print expects exactly one argument")
                _check_expression(call.args[0], names)
                statements.append(Print(call.args[0]))
                continue

        raise PolyglotError(f"unsupported statement: {type(node).__name__}")

    return statements


def _check_expression(node: ast.Expr, names: set[str]) -> None:
    if isinstance(node, ast.Literal):
        if type(node.value) is not int:
            raise PolyglotError("only integer literals are supported")
        if not I32_MIN <= node.value <= I32_MAX:
            raise PolyglotError("integer literal is outside the signed int32 range")
        return
    if isinstance(node, ast.Identifier):
        if node.name not in names:
            raise PolyglotError(f"undefined binding {node.name!r}")
        return
    if isinstance(node, ast.Unary):
        if node.op in ("+", "-"):
            _check_expression(node.operand, names)
            return
    if isinstance(node, ast.Binary):
        if node.op in ("+", "-", "*"):
            _check_expression(node.left, names)
            _check_expression(node.right, names)
            return
    raise PolyglotError(f"unsupported expression: {type(node).__name__}")


def _expression(node: ast.Expr) -> str:
    """Return a fully parenthesised expression, so precedence is preserved."""
    if isinstance(node, ast.Literal):
        return str(node.value)
    if isinstance(node, ast.Identifier):
        return node.name
    if isinstance(node, ast.Unary):
        return f"({node.op}{_expression(node.operand)})"
    if isinstance(node, ast.Binary):
        return f"({_expression(node.left)} {node.op} {_expression(node.right)})"
    raise PolyglotError(f"unsupported expression: {type(node).__name__}")


def _bindings(statements: list[Statement]) -> list[Binding]:
    return [item for item in statements if isinstance(item, Binding)]


def _prints(statements: list[Statement]) -> list[Print]:
    return [item for item in statements if isinstance(item, Print)]


def emit_cpp(statements: list[Statement]) -> str:
    lines = ["#include <cstdint>", "#include <iostream>", "", "int main() {"]
    for binding in _bindings(statements):
        lines.append(f"    std::int32_t {binding.name} = {_expression(binding.expression)};")
    for item in _prints(statements):
        lines.append(f'    std::cout << {_expression(item.expression)} << "\\n";')
    lines += ["    return 0;", "}", ""]
    return "\n".join(lines)


def emit_csharp(statements: list[Statement]) -> str:
    lines = ["using System;", "", "class Program {", "    static void Main() {"]
    for binding in _bindings(statements):
        lines.append(f"        int {binding.name} = {_expression(binding.expression)};")
    for item in _prints(statements):
        lines.append(f"        Console.WriteLine({_expression(item.expression)});")
    lines += ["    }", "}", ""]
    return "\n".join(lines)


def emit_vb(statements: list[Statement]) -> str:
    lines = ["Module Program", "    Sub Main()"]
    for binding in _bindings(statements):
        lines.append(f"        Dim {binding.name} As Integer = {_expression(binding.expression)}")
    for item in _prints(statements):
        lines.append(f"        Console.WriteLine({_expression(item.expression)})")
    lines += ["    End Sub", "End Module", ""]
    return "\n".join(lines)


def emit_rust(statements: list[Statement]) -> str:
    lines = ["fn main() {"]
    for binding in _bindings(statements):
        lines.append(f"    let {binding.name}: i32 = {_expression(binding.expression)};")
    for item in _prints(statements):
        lines.append(f'    println!("{{}}", {_expression(item.expression)});')
    lines += ["}", ""]
    return "\n".join(lines)


def emit_javascript(statements: list[Statement]) -> str:
    lines = []
    for binding in _bindings(statements):
        lines.append(f"let {binding.name} = {_expression(binding.expression)};")
    for item in _prints(statements):
        lines.append(f"console.log({_expression(item.expression)});")
    return "\n".join(lines) + "\n"


def emit_typescript(statements: list[Statement]) -> str:
    lines = []
    for binding in _bindings(statements):
        lines.append(f"let {binding.name}: number = {_expression(binding.expression)};")
    for item in _prints(statements):
        lines.append(f"console.log({_expression(item.expression)});")
    return "\n".join(lines) + "\n"


def emit_python(statements: list[Statement]) -> str:
    lines = []
    for binding in _bindings(statements):
        lines.append(f"{binding.name} = {_expression(binding.expression)}")
    for item in _prints(statements):
        lines.append(f"print({_expression(item.expression)})")
    return "\n".join(lines) + "\n"


def emit_swift(statements: list[Statement]) -> str:
    lines = []
    for binding in _bindings(statements):
        lines.append(f"let {binding.name}: Int32 = {_expression(binding.expression)}")
    for item in _prints(statements):
        lines.append(f"print({_expression(item.expression)})")
    return "\n".join(lines) + "\n"


def emit_kotlin(statements: list[Statement]) -> str:
    lines = ["fun main() {"]
    for binding in _bindings(statements):
        lines.append(f"    val {binding.name}: Int = {_expression(binding.expression)}")
    for item in _prints(statements):
        lines.append(f"    println({_expression(item.expression)})")
    lines += ["}", ""]
    return "\n".join(lines)


def emit_java(statements: list[Statement]) -> str:
    lines = [
        "public class Program {",
        "    public static void main(String[] args) {",
    ]
    for binding in _bindings(statements):
        lines.append(f"        int {binding.name} = {_expression(binding.expression)};")
    for item in _prints(statements):
        lines.append(f"        System.out.println({_expression(item.expression)});")
    lines += ["    }", "}", ""]
    return "\n".join(lines)


def emit_ruby(statements: list[Statement]) -> str:
    lines = []
    for binding in _bindings(statements):
        lines.append(f"{binding.name} = {_expression(binding.expression)}")
    for item in _prints(statements):
        lines.append(f"puts({_expression(item.expression)})")
    return "\n".join(lines) + "\n"


def emit_go(statements: list[Statement]) -> str:
    lines = ["package main", "", 'import "fmt"', "", "func main() {"]
    for binding in _bindings(statements):
        lines.append(f"\tvar {binding.name} int32 = {_expression(binding.expression)}")
        lines.append(f"\t_ = {binding.name}")
    for item in _prints(statements):
        lines.append(f"\tfmt.Println({_expression(item.expression)})")
    lines += ["}", ""]
    return "\n".join(lines)


EMITTERS = {
    "cpp": emit_cpp,
    "cs": emit_csharp,
    "vb": emit_vb,
    "rust": emit_rust,
    "js": emit_javascript,
    "ts": emit_typescript,
    "python": emit_python,
    "swift": emit_swift,
    "kotlin": emit_kotlin,
    "java": emit_java,
    "ruby": emit_ruby,
    "go": emit_go,
}


def emit_all(source: str) -> dict[str, str]:
    """Return ``{language: source_text}`` for every target."""
    statements = compile_source(source)
    return {language: emitter(statements) for language, emitter in EMITTERS.items()}


def write_all(directory: Path, source: str) -> list[Path]:
    """Write every target plus the FUS2 binary into *directory*."""
    outputs = emit_all(source)
    bytecode = compile_bytecode(source)
    directory.mkdir(parents=True, exist_ok=True)
    written: list[Path] = []
    for language, filename in LANGUAGES.items():
        path = directory / filename
        path.write_text(outputs[language], encoding="utf-8")
        written.append(path)
    binary = directory / "program.fbc"
    binary.write_bytes(bytecode)
    written.append(binary)
    return written
