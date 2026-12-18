"""Compile Fusion's bytecode subset to FUS2 stack bytecode.

Wire format
-----------

``FUS2`` (four bytes), one version byte (currently ``1``), a little-endian
uint32 line-table entry count, that many ``(uint32 code_offset, uint32 line)``
pairs, then the code section.  Code offsets in the line table and every jump,
call and function operand are relative to the start of the code section.

Operands are signed little-endian int32 for ``PUSH_I32``, jumps and calls,
unsigned little-endian uint16 for slots and string lengths, and one byte for
string data / ``CALL_INDIRECT`` argument counts.

``STORE_U16`` appends at ``len(slots)`` and updates an existing slot otherwise,
so a declaration inside a loop can run again without allocating a new slot.
Strings use UTF-8.  Functions get a fresh frame whose slots start with the
arguments; ``RET`` restores the caller frame and pushes one return value.

``FUS1`` files (``FUS1`` header, no line table, absolute file offsets) are still
accepted by :func:`decode_instructions` and the reference VM, so old bytecode
keeps running while new bytecode carries versioning, functions and strings.
"""

from __future__ import annotations

import hashlib
import struct
from dataclasses import dataclass, field
from struct import pack, pack_into

from . import ast_nodes as ast
from .errors import FusionError
from .lexer import Lexer
from .parser import Parser

HEADER = b"FUS2"
LEGACY_HEADER = b"FUS1"
VERSION = 1

(
    HALT,
    PUSH_I32,
    ADD,
    SUB,
    MUL,
    PRINT,
    LOAD_U16,
    STORE_U16,
    JMP,
    JZ,
    JNZ,
    EQ,
    NE,
    LT,
    LE,
    GT,
    GE,
    NOT,
    DUP,
    POP,
    CALL,
    RET,
    CALL_INDIRECT,
    PUSH_STR,
    CONCAT,
    ABS,
    MIN,
    MAX,
) = range(28)

MNEMONICS = (
    "HALT", "PUSH_I32", "ADD", "SUB", "MUL", "PRINT", "LOAD_U16",
    "STORE_U16", "JMP", "JZ", "JNZ", "EQ", "NE", "LT", "LE", "GT",
    "GE", "NOT", "DUP", "POP", "CALL", "RET", "CALL_INDIRECT",
    "PUSH_STR", "CONCAT", "ABS", "MIN", "MAX",
)

BINARY_OPS = {
    "+": ADD,
    "-": SUB,
    "*": MUL,
    "==": EQ,
    "!=": NE,
    "<": LT,
    "<=": LE,
    ">": GT,
    ">=": GE,
}
I32_MIN = -(1 << 31)
I32_MAX = (1 << 31) - 1
MAX_SLOTS = 1 << 16
MAX_STACK = 4096
MAX_FRAMES = 256
MAX_STEPS = 16_000_000
MAX_CODE = I32_MAX


class FusionBytecodeError(FusionError):
    """The source cannot be represented in the bytecode subset."""


@dataclass
class Instruction:
    """One decoded instruction, with offsets relative to the code section."""

    offset: int
    opcode: int
    size: int
    operands: tuple[int | str, ...] = ()
    target: int | None = None
    argc: int | None = None

    @property
    def mnemonic(self) -> str:
        return MNEMONICS[self.opcode] if self.opcode < len(MNEMONICS) else "?"


@dataclass
class Decoded:
    version: int
    code: bytes
    lines: list[tuple[int, int]] = field(default_factory=list)
    jump_base: int = 0
    instructions: list[Instruction] = field(default_factory=list)
    format: str = "FUS2"

    def line_for(self, offset: int) -> int | None:
        line = None
        for start, value in self.lines:
            if start > offset:
                break
            line = value
        return line


def compile_source(source: str, filename: str | None = None) -> bytes:
    """Parse and compile source without running it or writing any files."""
    try:
        tokens = Lexer(source).tokenize()
        program = Parser(tokens).parse()
        if filename is not None:
            from .modules import expand_program

            program = expand_program(program, filename)
        return compile_program(program)
    except RecursionError as exc:
        raise FusionBytecodeError("source is too deeply nested") from exc


def compile_program(program: ast.Program) -> bytes:
    """Compile an already parsed (and import-expanded) program."""
    data = _Compiler().compile(program)
    problems = verify_bytecode(data)
    if problems:
        raise FusionBytecodeError(f"internal verifier failure: {problems[0]}")
    return data


class _Chunk:
    __slots__ = ("code", "lines", "patches")

    def __init__(self) -> None:
        self.code = bytearray()
        self.lines: list[tuple[int, int]] = []
        # (operand offset, label, is_function_reference)
        self.patches: list[tuple[int, str, bool]] = []


class _Loop:
    __slots__ = ("continue_label", "end_label")

    def __init__(self, continue_label: str, end_label: str) -> None:
        self.continue_label = continue_label
        self.end_label = end_label


class _Compiler:
    def __init__(self) -> None:
        self.chunks: list[_Chunk] = [_Chunk()]
        self.chunk_index = 0
        self.chunk_slots: list[int] = [0]
        self.chunk_params: list[int] = [0]
        self.labels: dict[str, tuple[int, int]] = {}
        self.label_counter = 0
        self.functions: dict[str, tuple[int, list[str]]] = {}
        self.slots: dict[str, int] = {}
        self.next_slot = 0
        self.constants: set[str] = set()
        self.loops: list[_Loop] = []
        self.in_function = False
        self.line = 1

    @property
    def code(self) -> bytearray:
        return self.chunks[self.chunk_index].code

    # Emission ---------------------------------------------------------------

    def _emit(self, *data: int) -> None:
        chunk = self.chunks[self.chunk_index]
        if not chunk.lines or chunk.lines[-1][1] != self.line:
            chunk.lines.append((len(chunk.code), self.line))
        chunk.code.extend(data)

    def _emit_jump(self, opcode: int, label: str) -> None:
        self._emit(opcode)
        chunk = self.chunks[self.chunk_index]
        chunk.patches.append((len(chunk.code), label, False))
        chunk.code.extend(b"\0\0\0\0")

    def _emit_label_ref(self, label: str) -> None:
        self._emit(PUSH_I32)
        chunk = self.chunks[self.chunk_index]
        chunk.patches.append((len(chunk.code), label, True))
        chunk.code.extend(b"\0\0\0\0")

    def _emit_str(self, value: str) -> None:
        data = value.encode("utf-8")
        if len(data) > 0xFFFF:
            raise FusionBytecodeError("string literal is longer than 65535 bytes")
        self._emit(PUSH_STR)
        self.code.extend(pack("<H", len(data)))
        self.code.extend(data)

    def _mark(self, label: str) -> None:
        self.labels[label] = (self.chunk_index, len(self.code))

    def _new_label(self) -> str:
        self.label_counter += 1
        return f"L{self.label_counter:04d}"

    def _push_integer(self, value: int) -> None:
        if not I32_MIN <= value <= I32_MAX:
            raise FusionBytecodeError("integer literal is outside the signed int32 range")
        self._emit(PUSH_I32)
        self.code.extend(pack("<i", value))

    def _emit_slot(self, opcode: int, slot: int) -> None:
        self._emit(opcode)
        self.code.extend(pack("<H", slot))

    # Program ----------------------------------------------------------------

    def compile(self, program: ast.Program) -> bytes:
        declarations: dict[str, ast.FunctionDecl] = {}
        for statement in program.body:
            if isinstance(statement, ast.FunctionDecl):
                if statement.name in declarations:
                    raise FusionBytecodeError(f"duplicate function {statement.name!r}")
                declarations[statement.name] = statement

        for name, declaration in declarations.items():
            index = len(self.chunks)
            self.chunks.append(_Chunk())
            self.chunk_slots.append(0)
            self.chunk_params.append(len(declaration.params))
            self.functions[name] = (index, list(declaration.params))
            self.labels[f"fn:{name}"] = (index, 0)

        self.chunk_index = 0
        for statement in program.body:
            self.statement(statement)
        self._emit(HALT)
        self.chunk_slots[0] = self.next_slot

        for name, declaration in declarations.items():
            self._compile_function(name, declaration)

        self._optimize()
        return self._finish()

    def _compile_function(self, name: str, declaration: ast.FunctionDecl) -> None:
        self.chunk_index = self.functions[name][0]
        self.slots = {param: index for index, param in enumerate(declaration.params)}
        self.next_slot = len(declaration.params)
        self.constants = set()
        self.loops = []
        self.in_function = True
        self.line = getattr(declaration, "line", 1) or 1
        for statement in declaration.body.body:
            self.statement(statement)
        self._push_integer(0)
        self._emit(RET)
        self.chunk_slots[self.chunk_index] = self.next_slot
        self.in_function = False

    def _instruction_size(self, code: bytearray, position: int) -> int:
        if position >= len(code):
            return 0
        opcode = code[position]
        if opcode == PUSH_I32:
            return 5
        if opcode in (LOAD_U16, STORE_U16):
            return 3
        if opcode in (JMP, JZ, JNZ):
            return 5
        if opcode == CALL:
            return 6
        if opcode == CALL_INDIRECT:
            return 2
        if opcode == PUSH_STR:
            if position + 2 > len(code):
                return len(code) - position
            length = int.from_bytes(code[position + 1:position + 3], "little")
            return min(3 + length, len(code) - position)
        return 1

    def _optimize(self) -> None:
        """Apply conservative dead-code elimination and jump threading."""
        for chunk_index, chunk in enumerate(self.chunks):
            code = chunk.code
            n = len(code)
            if n == 0:
                continue

            instructions: list[dict[str, int]] = []
            position = 0
            while position < n:
                size = self._instruction_size(code, position)
                if size < 1 or position + size > n:
                    break
                instructions.append({"start": position, "end": position + size, "op": code[position]})
                position += size
            if position != n:
                # Leave malformed chunks untouched.
                continue

            offset_to_index = {instruction["start"]: index for index, instruction in enumerate(instructions)}
            chunk_labels = {
                label: offset
                for label, (index, offset) in self.labels.items()
                if index == chunk_index
            }
            label_to_index = {
                label: offset_to_index[offset]
                for label, offset in chunk_labels.items()
                if offset in offset_to_index
            }
            patch_by_position = {patch[0]: patch for patch in chunk.patches}

            def jump_target_label(instruction: dict[str, int]) -> str | None:
                if instruction["op"] not in (JMP, JZ, JNZ):
                    return None
                patch = patch_by_position.get(instruction["start"] + 1)
                if patch is None:
                    return None
                return patch[1]

            def thread(label: str) -> str:
                seen: set[str] = set()
                current = label
                while current in label_to_index:
                    instruction = instructions[label_to_index[current]]
                    if instruction["op"] != JMP:
                        break
                    target = jump_target_label(instruction)
                    if target is None or target in seen:
                        break
                    seen.add(current)
                    current = target
                return current

            threaded = {label: thread(label) for label in chunk_labels}

            label_targets = set(chunk_labels.values())
            kept = [True] * len(instructions)
            index = 0
            while index < len(instructions):
                if instructions[index]["op"] in (HALT, RET, JMP):
                    next_index = index + 1
                    while (
                        next_index < len(instructions)
                        and instructions[next_index]["start"] not in label_targets
                    ):
                        # Keep the chunk's implicit final terminator.
                        if (
                            next_index == len(instructions) - 1
                            and instructions[next_index]["op"] in (HALT, RET)
                        ):
                            break
                        kept[next_index] = False
                        next_index += 1
                    index = next_index
                else:
                    index += 1

            old_to_new = [0] * (n + 1)
            cursor = 0
            for instruction_index, instruction in enumerate(instructions):
                size = instruction["end"] - instruction["start"]
                if kept[instruction_index]:
                    for byte in range(instruction["start"], instruction["end"] + 1):
                        old_to_new[byte] = cursor + (byte - instruction["start"])
                    cursor += size
                else:
                    for byte in range(instruction["start"], instruction["end"] + 1):
                        old_to_new[byte] = cursor
            old_to_new[n] = cursor

            new_patches: list[tuple[int, str, bool]] = []
            for position_patch, label, is_reference in chunk.patches:
                owner_index = None
                for instruction_index, instruction in enumerate(instructions):
                    if instruction["start"] <= position_patch < instruction["end"]:
                        owner_index = instruction_index
                        break
                if owner_index is None or not kept[owner_index]:
                    continue
                new_label = label
                if not is_reference and label in threaded:
                    new_label = threaded[label]
                new_patches.append((old_to_new[position_patch], new_label, is_reference))

            new_lines: list[tuple[int, int]] = []
            for offset, line in chunk.lines:
                safe_offset = offset if offset <= n else n
                new_lines.append((old_to_new[safe_offset], line))

            new_code = bytearray()
            for instruction_index, instruction in enumerate(instructions):
                if kept[instruction_index]:
                    new_code.extend(code[instruction["start"]:instruction["end"]])
            chunk.code = new_code
            chunk.patches = new_patches
            chunk.lines = new_lines

            for label, (stored_index, offset) in list(self.labels.items()):
                if stored_index != chunk_index:
                    continue
                safe_offset = offset if offset <= n else n
                self.labels[label] = (stored_index, old_to_new[safe_offset])

    def _finish(self) -> bytes:
        # Every frame reserves all of its slots up front.  A declaration that
        # is skipped by a branch must not leave a hole: STORE_U16 appends in
        # slot order, so an unvisited lower slot would break contiguity.
        prologues: list[bytearray] = []
        deltas: list[int] = []
        for index, chunk in enumerate(self.chunks):
            prologue = bytearray()
            for slot in range(self.chunk_params[index], self.chunk_slots[index]):
                prologue.extend(pack("<Bi", PUSH_I32, 0))
                prologue.extend(pack("<BH", STORE_U16, slot))
            prologues.append(prologue)
            deltas.append(len(prologue))

        adjusted: dict[str, tuple[int, int]] = {}
        for label, (index, offset) in self.labels.items():
            if offset == 0 and label.startswith("fn:"):
                adjusted[label] = (index, 0)
            else:
                adjusted[label] = (index, offset + deltas[index])
        self.labels = adjusted

        bases: list[int] = []
        total = 0
        for index, chunk in enumerate(self.chunks):
            bases.append(total)
            total += deltas[index] + len(chunk.code)
        if total > MAX_CODE:
            raise FusionBytecodeError("program is too large for 32-bit code offsets")

        for index, chunk in enumerate(self.chunks):
            for position, label, is_reference in chunk.patches:
                if label not in self.labels:
                    raise FusionBytecodeError(f"unresolved label {label!r}")
                label_chunk, label_offset = self.labels[label]
                target = bases[label_chunk] + label_offset
                value = -(target + 1) if is_reference else target
                pack_into("<i", chunk.code, position, value)

        lines: list[tuple[int, int]] = []
        for index, chunk in enumerate(self.chunks):
            for offset, line in chunk.lines:
                position = 0 if offset == 0 else offset + deltas[index]
                lines.append((bases[index] + position, line))
        lines.sort()

        out = bytearray(HEADER)
        out.append(VERSION)
        out.extend(struct.pack("<I", len(lines)))
        for offset, line in lines:
            out.extend(struct.pack("<II", offset, line))
        for index, chunk in enumerate(self.chunks):
            out.extend(prologues[index])
            out.extend(chunk.code)
        return bytes(out)

    # Statements -------------------------------------------------------------

    def _set_line(self, node: ast.Node) -> None:
        line = getattr(node, "line", None)
        if isinstance(line, int) and line > 0:
            self.line = line

    def _scoped_block(self, body: list[ast.Stmt]) -> None:
        """Compile a nested block and drop its bindings afterwards."""
        saved = self.slots.copy()
        for statement in body:
            self.statement(statement)
        # Restore the visible bindings.  `next_slot` keeps its high-water mark on
        # purpose: the function prologue initialises every slot up to it, so a
        # declaration inside a skipped branch still reserves its index.
        self.slots = saved

    def statement(self, node: ast.Stmt) -> None:
        self._set_line(node)
        if isinstance(node, ast.Let):
            self.declare(node)
            return
        if isinstance(node, ast.Assign):
            self.assign(node)
            return
        if isinstance(node, ast.If):
            self.if_statement(node)
            return
        if isinstance(node, ast.While):
            self.while_statement(node)
            return
        if isinstance(node, ast.ForIn):
            self.for_statement(node)
            return
        if isinstance(node, ast.Break):
            if not self.loops:
                raise FusionBytecodeError("'break' outside a loop")
            self._emit_jump(JMP, self.loops[-1].end_label)
            return
        if isinstance(node, ast.Continue):
            if not self.loops:
                raise FusionBytecodeError("'continue' outside a loop")
            self._emit_jump(JMP, self.loops[-1].continue_label)
            return
        if isinstance(node, ast.Return):
            if not self.in_function:
                raise FusionBytecodeError("'return' outside a function")
            if node.value is None:
                self._push_integer(0)
            else:
                self.expression(node.value)
            self._emit(RET)
            return
        if isinstance(node, ast.FunctionDecl):
            if self.in_function:
                raise FusionBytecodeError("nested function declarations are not supported")
            return
        if isinstance(node, ast.ExprStmt) and isinstance(node.expr, ast.Call):
            call = node.expr
            if isinstance(call.callee, ast.Identifier) and call.callee.name == "print":
                if "print" in self.slots or "print" in self.functions:
                    raise FusionBytecodeError("the print built-in is shadowed by a binding")
                if len(call.args) != 1:
                    raise FusionBytecodeError("print expects exactly one argument")
                self.expression(call.args[0])
                self._emit(PRINT)
                return
            # A call used as a statement exists for its side effects; discard
            # the returned value.
            self.expression(call)
            self._emit(POP)
            return
        raise FusionBytecodeError(f"unsupported statement: {type(node).__name__}")

    def declare(self, node: ast.Let) -> None:
        if node.name in self.slots:
            raise FusionBytecodeError(f"duplicate binding {node.name!r}")
        if node.name in self.functions:
            raise FusionBytecodeError(f"binding {node.name!r} shadows a function")
        if node.value is None:
            raise FusionBytecodeError(f"binding {node.name!r} needs an initializer")
        slot = self.next_slot
        if slot >= MAX_SLOTS:
            raise FusionBytecodeError("too many bindings for 16-bit slots")
        self.next_slot += 1
        self.expression(node.value)
        self._emit_slot(STORE_U16, slot)
        self.slots[node.name] = slot
        if node.const:
            self.constants.add(node.name)

    def assign(self, node: ast.Assign) -> None:
        if not isinstance(node.target, ast.Identifier):
            raise FusionBytecodeError("only simple name assignment is supported")
        slot = self.slots.get(node.target.name)
        if slot is None:
            raise FusionBytecodeError(f"undefined binding {node.target.name!r}")
        if node.target.name in self.constants:
            raise FusionBytecodeError(f"cannot reassign constant {node.target.name!r}")
        if node.op == "=":
            self.expression(node.value)
        else:
            opcode = BINARY_OPS.get(node.op[:-1])
            if opcode is None:
                raise FusionBytecodeError(f"unsupported assignment operator {node.op!r}")
            self._emit_slot(LOAD_U16, slot)
            self.expression(node.value)
            self._emit(opcode)
        self._emit_slot(STORE_U16, slot)

    def if_statement(self, node: ast.If) -> None:
        end_jumps: list[str] = []
        for condition, body in node.branches:
            self.expression(condition)
            next_branch = self._new_label()
            self._emit_jump(JZ, next_branch)
            self._scoped_block(body.body)
            target = self._new_label()
            self._emit_jump(JMP, target)
            end_jumps.append(target)
            self._mark(next_branch)
        if node.else_block is not None:
            self._scoped_block(node.else_block.body)
        for label in end_jumps:
            self._mark(label)

    def while_statement(self, node: ast.While) -> None:
        start = self._new_label()
        end = self._new_label()
        self._mark(start)
        self.expression(node.condition)
        self._emit_jump(JZ, end)
        self.loops.append(_Loop(start, end))
        self._scoped_block(node.body.body)
        self.loops.pop()
        self._emit_jump(JMP, start)
        self._mark(end)

    def for_statement(self, node: ast.ForIn) -> None:
        if not isinstance(node.iterable, ast.Call):
            raise FusionBytecodeError("for-loops support only range(...) iterables")
        call = node.iterable
        if not (isinstance(call.callee, ast.Identifier) and call.callee.name == "range"):
            raise FusionBytecodeError("for-loops support only range(...) iterables")
        if not 1 <= len(call.args) <= 3:
            raise FusionBytecodeError("range expects 1-3 arguments")
        if node.name in self.slots:
            raise FusionBytecodeError(f"duplicate binding {node.name!r}")

        start_slot = self._allocate_hidden()
        stop_slot = self._allocate_hidden()
        step = 1
        if len(call.args) == 3:
            value = _int_literal(call.args[2])
            if value is None:
                raise FusionBytecodeError("for-loop range step must be an integer literal")
            step = value
            if step == 0:
                raise FusionBytecodeError("range step cannot be zero")

        if len(call.args) == 1:
            self.expression(call.args[0])
            self._push_integer(0)
            self._emit_slot(STORE_U16, start_slot)
            self._emit_slot(STORE_U16, stop_slot)
        else:
            self.expression(call.args[0])
            self._emit_slot(STORE_U16, start_slot)
            self.expression(call.args[1])
            self._emit_slot(STORE_U16, stop_slot)

        index_slot = self._allocate_hidden()
        self._emit_slot(LOAD_U16, start_slot)
        self._emit_slot(STORE_U16, index_slot)
        self.slots[node.name] = index_slot

        condition = self._new_label()
        increment = self._new_label()
        end = self._new_label()
        self._mark(condition)
        self._emit_slot(LOAD_U16, index_slot)
        self._emit_slot(LOAD_U16, stop_slot)
        self._emit(GT if step < 0 else LT)
        self._emit_jump(JZ, end)

        self.loops.append(_Loop(increment, end))
        self._scoped_block(node.body.body)
        self.loops.pop()
        self._mark(increment)
        self._emit_slot(LOAD_U16, index_slot)
        self._push_integer(step)
        self._emit(ADD)
        self._emit_slot(STORE_U16, index_slot)
        self._emit_jump(JMP, condition)
        self._mark(end)
        self.slots.pop(node.name, None)

    def _allocate_hidden(self) -> int:
        slot = self.next_slot
        self.next_slot += 1
        if self.next_slot > MAX_SLOTS:
            raise FusionBytecodeError("too many bindings for 16-bit slots")
        return slot

    # Expressions ------------------------------------------------------------

    def expression(self, node: ast.Expr) -> None:
        if isinstance(node, (ast.Literal, ast.Unary, ast.Binary)):
            constant = _constant_int(node)
            if constant is not None:
                self._push_integer(constant)
                return
        if isinstance(node, ast.Literal):
            if type(node.value) is int:
                self._push_integer(node.value)
                return
            if isinstance(node.value, str):
                self._emit_str(node.value)
                return
            raise FusionBytecodeError("only integer and string literals are supported")
        if isinstance(node, ast.Identifier):
            slot = self.slots.get(node.name)
            if slot is not None:
                self._emit_slot(LOAD_U16, slot)
                return
            if node.name in self.functions:
                self._emit_label_ref(f"fn:{node.name}")
                return
            raise FusionBytecodeError(f"undefined binding {node.name!r}")
        if isinstance(node, ast.Unary):
            if node.op == "+":
                self.expression(node.operand)
                return
            if node.op == "-":
                operand = node.operand
                if isinstance(operand, ast.Literal) and type(operand.value) is int:
                    if operand.value == I32_MAX + 1:
                        self._push_integer(I32_MIN)
                        return
                    if operand.value > I32_MAX:
                        raise FusionBytecodeError(
                            "integer literal is outside the signed int32 range"
                        )
                    self._push_integer(-operand.value)
                    return
                self._push_integer(0)
                self.expression(operand)
                self._emit(SUB)
                return
            if node.op == "not":
                self.expression(node.operand)
                self._emit(NOT)
                return
            raise FusionBytecodeError(f"unsupported unary operator {node.op!r}")
        if isinstance(node, ast.Logical):
            self.expression(node.left)
            self._emit(DUP)
            jump = self._new_label()
            self._emit_jump(JZ if node.op in ("and", "&&") else JNZ, jump)
            self._emit(POP)
            self.expression(node.right)
            self._mark(jump)
            return
        if isinstance(node, ast.Binary):
            opcode = BINARY_OPS.get(node.op)
            if opcode is None:
                raise FusionBytecodeError(f"unsupported binary operator {node.op!r}")
            self.expression(node.left)
            self.expression(node.right)
            self._emit(opcode)
            return
        if isinstance(node, ast.Call):
            self.call(node)
            return
        raise FusionBytecodeError(f"unsupported expression: {type(node).__name__}")

    def call(self, node: ast.Call) -> None:
        if isinstance(node.callee, ast.Identifier):
            name = node.callee.name
            if name == "print":
                raise FusionBytecodeError("print is a statement in bytecode, not an expression")
            if name in self.slots:
                for argument in node.args:
                    self.expression(argument)
                self._emit_slot(LOAD_U16, self.slots[name])
                self._emit_call_indirect(len(node.args))
                return
            if name in self.functions:
                self._check_arity(name, node)
                for argument in node.args:
                    self.expression(argument)
                self._emit(CALL)
                chunk = self.chunks[self.chunk_index]
                chunk.patches.append((len(chunk.code), f"fn:{name}", False))
                chunk.code.extend(b"\0\0\0\0")
                if len(node.args) > 0xFF:
                    raise FusionBytecodeError("too many arguments")
                self._emit(len(node.args))
                return
            if name == "abs" and len(node.args) == 1:
                self.expression(node.args[0])
                self._emit(ABS)
                return
            if name in ("min", "max") and len(node.args) == 2:
                self.expression(node.args[0])
                self.expression(node.args[1])
                self._emit(MIN if name == "min" else MAX)
                return
            raise FusionBytecodeError(f"undefined function {name!r}")
        self.expression(node.callee)
        for argument in node.args:
            self.expression(argument)
        self._emit_call_indirect(len(node.args))

    def _emit_call_indirect(self, count: int) -> None:
        if count > 0xFF:
            raise FusionBytecodeError("too many arguments")
        self._emit(CALL_INDIRECT, count)

    def _check_arity(self, name: str, node: ast.Call) -> None:
        params = self.functions[name][1]
        if len(params) != len(node.args):
            raise FusionBytecodeError(
                f"{name} expects {len(params)} argument(s), got {len(node.args)}"
            )


def _int_literal(node: ast.Expr) -> int | None:
    """Return a signed integer literal, including ``-1`` parsed as a unary node."""
    if isinstance(node, ast.Literal) and type(node.value) is int:
        return node.value if I32_MIN <= node.value <= I32_MAX else None
    if isinstance(node, ast.Unary) and node.op in ("+", "-"):
        value = _int_literal(node.operand)
        if value is not None:
            result = -value if node.op == "-" else value
            if I32_MIN <= result <= I32_MAX:
                return result
    return None


def _constant_int(node: ast.Expr) -> int | None:
    """Fold an int32-only constant subtree; return None when it is not constant."""
    if isinstance(node, ast.Literal):
        if type(node.value) is int and I32_MIN <= node.value <= I32_MAX:
            return node.value
        return None
    if isinstance(node, ast.Unary) and node.op in ("+", "-"):
        value = _constant_int(node.operand)
        if value is None:
            return None
        result = -value if node.op == "-" else value
        return result if I32_MIN <= result <= I32_MAX else None
    if isinstance(node, ast.Binary) and node.op in ("+", "-", "*"):
        left = _constant_int(node.left)
        right = _constant_int(node.right)
        if left is None or right is None:
            return None
        value = (
            left + right
            if node.op == "+"
            else left - right
            if node.op == "-"
            else left * right
        )
        return value if I32_MIN <= value <= I32_MAX else None
    return None


# Decoding, verification and disassembly -------------------------------------


def _read_u16(data: bytes, position: int) -> tuple[int, int]:
    if position + 2 > len(data):
        raise FusionBytecodeError("truncated bytecode")
    return struct.unpack_from("<H", data, position)[0], position + 2


def _read_i32(data: bytes, position: int) -> tuple[int, int]:
    if position + 4 > len(data):
        raise FusionBytecodeError("truncated bytecode")
    return struct.unpack_from("<i", data, position)[0], position + 4


def decode_header(data: bytes) -> tuple[int, int]:
    """Return ``(version, code_start)`` and validate the header."""
    if data[:4] == LEGACY_HEADER:
        return 1, 4
    if data[:4] != HEADER:
        raise FusionBytecodeError("invalid FUS2 header")
    if len(data) < 9:
        raise FusionBytecodeError("truncated bytecode")
    version = data[4]
    if version != VERSION:
        raise FusionBytecodeError(f"unsupported FUS2 version {version}")
    count = struct.unpack_from("<I", data, 5)[0]
    table_end = 9 + count * 8
    if table_end > len(data):
        raise FusionBytecodeError("truncated line table")
    return version, table_end


def _read_lines(data: bytes) -> list[tuple[int, int]]:
    if data[:4] == LEGACY_HEADER:
        return []
    count = struct.unpack_from("<I", data, 5)[0]
    lines = []
    for index in range(count):
        offset, line = struct.unpack_from("<II", data, 9 + index * 8)
        lines.append((offset, line))
    return lines


def decode_instructions(data: bytes) -> Decoded:
    """Decode the whole program, raising FusionBytecodeError on malformed input."""
    version, code_start = decode_header(data)
    code = data[code_start:]
    lines = _read_lines(data)
    jump_base = 4 if data[:4] == LEGACY_HEADER else 0
    position = 0
    instructions: list[Instruction] = []
    while position < len(code):
        offset = position
        opcode = code[position]
        position += 1
        operands: tuple[int | str, ...] = ()
        target = None
        argc = None
        if opcode == PUSH_I32:
            value, position = _read_i32(code, position)
            operands = (value,)
        elif opcode in (JMP, JZ, JNZ):
            value, position = _read_i32(code, position)
            target = value - jump_base
            operands = (target,)
        elif opcode == CALL:
            value, position = _read_i32(code, position)
            target = value - jump_base
            if position >= len(code):
                raise FusionBytecodeError("truncated bytecode")
            argc = code[position]
            position += 1
            operands = (target, argc)
        elif opcode == CALL_INDIRECT:
            if position >= len(code):
                raise FusionBytecodeError("truncated bytecode")
            argc = code[position]
            position += 1
            operands = (argc,)
        elif opcode in (LOAD_U16, STORE_U16):
            value, position = _read_u16(code, position)
            operands = (value,)
        elif opcode == PUSH_STR:
            length, position = _read_u16(code, position)
            if position + length > len(code):
                raise FusionBytecodeError("truncated string literal")
            try:
                text = code[position:position + length].decode("utf-8")
            except UnicodeDecodeError as exc:
                raise FusionBytecodeError("string literal is not valid UTF-8") from exc
            operands = (text,)
            position += length
        elif opcode in (HALT, ADD, SUB, MUL, PRINT, EQ, NE, LT, LE, GT, GE,
                        NOT, DUP, POP, RET, CONCAT, ABS, MIN, MAX):
            pass
        else:
            raise FusionBytecodeError(f"unknown opcode {opcode} at code offset {offset}")
        instructions.append(
            Instruction(offset, opcode, position - offset, operands, target, argc)
        )
    return Decoded(
        version=version,
        code=code,
        lines=lines,
        jump_base=jump_base,
        instructions=instructions,
        format="FUS1" if data[:4] == LEGACY_HEADER else "FUS2",
    )


@dataclass
class _Validation:
    decoded: Decoded | None
    problems: list[str]
    entries: set[int]


def _previous_opcodes(decoded: Decoded) -> dict[int, int]:
    previous: dict[int, int] = {}
    for index, instruction in enumerate(decoded.instructions):
        if index == 0:
            continue
        prior = decoded.instructions[index - 1]
        if prior.offset + prior.size == instruction.offset:
            previous[instruction.offset] = prior.opcode
    return previous


def _function_entry_point(target: int, main_halt: int, first_entry: int | None,
                          starts: set[int], previous: dict[int, int]) -> bool:
    if target <= main_halt or target not in starts:
        return False
    if first_entry is not None and target == first_entry:
        return True
    return previous.get(target) == RET


def _prologue_slots(decoded: Decoded, entry: int) -> int | None:
    instructions = decoded.instructions
    by_offset = {instruction.offset: index for index, instruction in enumerate(instructions)}
    index = by_offset.get(entry)
    if index is None or index + 1 >= len(instructions):
        return None
    first = instructions[index]
    second = instructions[index + 1]
    if (
        first.opcode == PUSH_I32
        and first.operands == (0,)
        and second.opcode == STORE_U16
        and second.offset == first.offset + first.size
    ):
        return int(second.operands[0])
    return None


def _initial_slots_for_entry(decoded: Decoded, entry: int) -> int:
    prologue = _prologue_slots(decoded, entry)
    if prologue is not None:
        return prologue
    starts = {instruction.offset for instruction in decoded.instructions}
    by_offset = {instruction.offset: instruction for instruction in decoded.instructions}
    seen: set[int] = set()
    queue = [entry]
    highest = -1
    while queue:
        offset = queue.pop()
        if offset in seen:
            continue
        instruction = by_offset.get(offset)
        if instruction is None:
            continue
        seen.add(offset)
        if instruction.opcode in (LOAD_U16, STORE_U16):
            highest = max(highest, int(instruction.operands[0]))
        if instruction.opcode in (HALT, RET):
            continue
        if instruction.target is not None and instruction.target in starts:
            queue.append(instruction.target)
        nxt = instruction.offset + instruction.size
        if nxt in starts:
            queue.append(nxt)
    return highest + 1


def _analyze_frame(
    decoded: Decoded,
    entry: int,
    initial_slots: int,
    is_main: bool,
    main_halt: int,
    first_entry: int | None,
    previous: dict[int, int],
    legacy: bool,
) -> tuple[list[str], set[int]]:
    code = decoded.code
    instructions = decoded.instructions
    starts = {instruction.offset for instruction in instructions}
    by_offset = {instruction.offset: instruction for instruction in instructions}
    problems: list[str] = []
    states: dict[int, tuple[int, int]] = {entry: (0, initial_slots)}
    queue = [entry]

    def add_problem(message: str) -> None:
        if message not in problems:
            problems.append(message)

    def enqueue(target: int, state: tuple[int, int], source: str) -> None:
        if target < 0 or target >= len(code):
            add_problem(f"{source} target is outside the bytecode")
            return
        if target not in starts:
            add_problem(f"{source} target is not an instruction boundary")
            return
        if is_main:
            if target > main_halt:
                add_problem(f"{source} crosses a function boundary")
                return
        elif target <= main_halt:
            add_problem(f"{source} crosses a function boundary")
            return
        old = states.get(target)
        if old is None:
            states[target] = state
            queue.append(target)
            return
        if old[0] != state[0]:
            add_problem(f"stack depth mismatch at code offset {target}")
        elif old[1] != state[1]:
            add_problem(f"slot count mismatch at code offset {target}")

    def need(depth: int, count: int) -> bool:
        if depth < count:
            add_problem("stack underflow")
            return False
        return True

    while queue and not problems:
        offset = queue.pop()
        instruction = by_offset[offset]
        depth, slot_count = states[offset]
        opcode = instruction.opcode
        next_depth = depth
        next_slots = slot_count

        if opcode == HALT:
            if not is_main:
                add_problem("HALT inside a function")
            elif not legacy and offset != main_halt:
                add_problem("HALT inside a function")
            elif depth != 0:
                add_problem("nonempty stack at HALT")
            continue
        if opcode == RET:
            if is_main:
                add_problem("RET outside a function")
            elif depth != 1:
                add_problem("RET needs exactly one return value")
            continue
        if opcode in (PUSH_I32, PUSH_STR):
            next_depth = depth + 1
            if next_depth > MAX_STACK:
                add_problem("stack overflow")
                continue
        elif opcode == LOAD_U16:
            slot = int(instruction.operands[0])
            if slot >= slot_count:
                add_problem("slot does not exist")
                continue
            next_depth = depth + 1
            if next_depth > MAX_STACK:
                add_problem("stack overflow")
                continue
        elif opcode == STORE_U16:
            if not need(depth, 1):
                continue
            slot = int(instruction.operands[0])
            if slot > slot_count:
                add_problem("slots must be contiguous")
                continue
            if slot == slot_count:
                if slot_count >= MAX_SLOTS:
                    add_problem("too many slots")
                    continue
                next_slots = slot_count + 1
            next_depth = depth - 1
        elif opcode in (JMP, JZ, JNZ):
            if opcode in (JZ, JNZ):
                if not need(depth, 1):
                    continue
                next_depth = depth - 1
            target = instruction.target
            if target is None:
                add_problem("invalid jump target")
                continue
            enqueue(target, (next_depth, next_slots), "jump")
            if opcode != JMP:
                fallthrough = offset + instruction.size
                enqueue(fallthrough, (next_depth, next_slots), "control flow")
            continue
        elif opcode in (ADD, SUB, MUL, EQ, NE, LT, LE, GT, GE, MIN, MAX, CONCAT):
            if not need(depth, 2):
                continue
            next_depth = depth - 1
        elif opcode in (NOT, ABS):
            if not need(depth, 1):
                continue
        elif opcode == DUP:
            if not need(depth, 1):
                continue
            next_depth = depth + 1
            if next_depth > MAX_STACK:
                add_problem("stack overflow")
                continue
        elif opcode in (POP, PRINT):
            if not need(depth, 1):
                continue
            next_depth = depth - 1
        elif opcode == CALL:
            target = instruction.target
            argc = instruction.argc if instruction.argc is not None else 0
            if target is None or not _function_entry_point(
                target, main_halt, first_entry, starts, previous
            ):
                add_problem(
                    f"CALL at {offset} targets {target}, which is not a function entry"
                )
                continue
            if not need(depth, argc):
                continue
            next_depth = depth - argc + 1
            if next_depth > MAX_STACK:
                add_problem("stack overflow")
                continue
        elif opcode == CALL_INDIRECT:
            argc = instruction.argc if instruction.argc is not None else 0
            if not need(depth, argc + 1):
                continue
            next_depth = depth - argc
        else:
            add_problem(f"unknown opcode {opcode}")
            continue

        if next_depth < 0 or next_depth > MAX_STACK:
            add_problem("stack underflow" if next_depth < 0 else "stack overflow")
            continue
        if next_slots < 0 or next_slots > MAX_SLOTS:
            add_problem("too many slots")
            continue
        fallthrough = offset + instruction.size
        if fallthrough >= len(code):
            add_problem("missing HALT" if is_main else "function does not return")
            continue
        enqueue(fallthrough, (next_depth, next_slots), "control flow")

    return problems, set(states)


def analyze_bytecode(data: bytes) -> _Validation:
    """Decode and strictly validate bytecode, returning frame entry points."""
    try:
        decoded = decode_instructions(data)
    except FusionBytecodeError as exc:
        return _Validation(None, [exc.message], set())
    problems: list[str] = []
    code = decoded.code
    if not code:
        return _Validation(decoded, ["empty code section"], set())
    instructions = decoded.instructions
    starts = {instruction.offset for instruction in instructions}
    previous = _previous_opcodes(decoded)

    for instruction in instructions:
        if instruction.target is not None:
            target = instruction.target
            label = "jump target" if instruction.mnemonic in ("JMP", "JZ", "JNZ") else "call target"
            if target < 0 or target >= len(code):
                problems.append(
                    f"{instruction.mnemonic} at {instruction.offset} has {label} {target}, "
                    "outside the code section"
                )
            elif target not in starts:
                problems.append(
                    f"{instruction.mnemonic} at {instruction.offset} has {label} {target}, "
                    "which is not an instruction boundary"
                )

    if code[-1] not in (HALT, RET):
        problems.append("code does not end with HALT or RET")
    halts = [instruction for instruction in instructions if instruction.opcode == HALT]
    if decoded.format == "FUS1":
        if not halts:
            problems.append("code section has no HALT")
        elif halts[-1].offset != len(code) - 1:
            problems.append("trailing bytes after HALT")
    else:
        if not halts:
            problems.append("code section has no HALT")
        elif len(halts) != 1:
            problems.append("code section must have one HALT")

    last_offset = -1
    for offset, _line in decoded.lines:
        if offset < last_offset:
            problems.append("line table is not sorted")
        last_offset = offset
        if offset > len(code):
            problems.append("line table points past the code section")
        elif offset < len(code) and offset not in starts:
            problems.append(f"line table offset {offset} is not an instruction boundary")

    if problems:
        return _Validation(decoded, problems, set())

    legacy = decoded.format == "FUS1"
    main_halt = len(code) - 1 if legacy else halts[0].offset
    first_entry = None if legacy else (main_halt + 1 if main_halt + 1 < len(code) else None)

    direct_argcs: dict[int, set[int]] = {}
    for instruction in instructions:
        if instruction.opcode != CALL:
            continue
        target = instruction.target
        argc = instruction.argc if instruction.argc is not None else 0
        if target is None or not _function_entry_point(
            target, main_halt, first_entry, starts, previous
        ):
            problems.append(
                f"CALL at {instruction.offset} targets {target}, which is not a function entry"
            )
            continue
        direct_argcs.setdefault(target, set()).add(argc)
        prologue = _prologue_slots(decoded, target)
        if prologue is not None and argc != prologue:
            problems.append(
                f"CALL at {instruction.offset} passes {argc} argument(s), "
                f"but function entry {target} expects {prologue}"
            )
    for target, argcs in direct_argcs.items():
        if len(argcs) > 1:
            problems.append(f"conflicting argument counts at function entry {target}")
    if problems:
        return _Validation(decoded, problems, set())

    main_problems, main_visited = _analyze_frame(
        decoded, 0, 0, True, main_halt, first_entry, previous, legacy
    )
    if main_problems:
        return _Validation(decoded, main_problems, set())

    hard_entries: dict[int, int | None] = {}
    if first_entry is not None:
        hard_entries[first_entry] = None
    for target, argcs in direct_argcs.items():
        hard_entries[target] = next(iter(argcs))

    for entry in sorted(hard_entries):
        if hard_entries[entry] is None:
            hard_entries[entry] = _initial_slots_for_entry(decoded, entry)

    candidates: set[int] = set()
    for instruction in instructions:
        if instruction.opcode != PUSH_I32:
            continue
        value = int(instruction.operands[0])
        if value >= 0:
            continue
        target = -value - 1
        if (
            target not in hard_entries
            and target not in main_visited
            and _function_entry_point(target, main_halt, first_entry, starts, previous)
        ):
            candidates.add(target)

    accepted_entries: set[int] = set(hard_entries)
    covered: set[int] = set(main_visited)
    function_visited: dict[int, set[int]] = {}
    for entry in sorted(hard_entries):
        initial = hard_entries[entry]
        assert initial is not None
        if entry in covered:
            problems.append(f"function entry {entry} overlaps another frame")
            continue
        frame_problems, visited = _analyze_frame(
            decoded, entry, initial, False, main_halt, first_entry, previous, legacy
        )
        if frame_problems:
            problems.extend(frame_problems)
            continue
        if visited & covered:
            problems.append(f"function entry {entry} overlaps another frame")
            continue
        function_visited[entry] = visited
        covered |= visited

    for entry in sorted(candidates - accepted_entries):
        initial = _initial_slots_for_entry(decoded, entry)
        frame_problems, visited = _analyze_frame(
            decoded, entry, initial, False, main_halt, first_entry, previous, legacy
        )
        if frame_problems:
            continue
        if entry in covered or visited & covered:
            continue
        accepted_entries.add(entry)
        function_visited[entry] = visited
        covered |= visited

    return _Validation(decoded, problems, accepted_entries)


def verify_bytecode(data: bytes) -> list[str]:
    """Return human-readable problems with *data*; an empty list means valid."""
    return analyze_bytecode(data).problems


def disassemble(data: bytes) -> str:
    """Return a human-readable listing with labels for jump and call targets."""
    decoded = decode_instructions(data)
    code = decoded.code
    targets = sorted(
        {
            instruction.target
            for instruction in decoded.instructions
            if instruction.target is not None
        }
    )
    labels = {target: f"L{target:04d}" for target in targets}
    lines = [
        f"; {decoded.format} {len(code)} bytes of code, "
        f"{len(decoded.lines)} line entries"
    ]
    shown_line = None
    for instruction in decoded.instructions:
        if instruction.offset in labels:
            lines.append(f"{labels[instruction.offset]}:")
        line = decoded.line_for(instruction.offset)
        if line is not None and line != shown_line:
            lines.append(f"; line {line}")
            shown_line = line
        if instruction.opcode in (JMP, JZ, JNZ) and instruction.target is not None:
            operands: list[int | str] = [
                labels.get(instruction.target, str(instruction.target))
            ]
        elif instruction.opcode == CALL:
            operands = [
                labels.get(instruction.target, str(instruction.target)),
                instruction.argc if instruction.argc is not None else 0,
            ]
        elif instruction.opcode == PUSH_STR:
            operands = [repr(instruction.operands[0])]
        else:
            operands = list(instruction.operands)
        text = f"{instruction.offset:04d}  {instruction.mnemonic}"
        if operands:
            text += " " + " ".join(str(operand) for operand in operands)
        lines.append(text)
    return "\n".join(lines) + "\n"



def bytecode_hash(data: bytes) -> str:
    """Return the SHA-256 of the emitted bytecode for reproducible builds."""
    return hashlib.sha256(data).hexdigest()
