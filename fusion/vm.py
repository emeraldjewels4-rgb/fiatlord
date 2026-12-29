"""Execute FUS2 bytecode in Python.

The compiler and this VM are deliberately small: signed 32-bit integers,
strings, and fixed-width 16-bit slots.  The native runners in
``fusion/native`` and the Bun runner in ``fusion/js`` implement the same wire
format, described in ``fusion/bytecode.py``.  Legacy ``FUS1`` files are still
accepted so bytecode produced before the versioned format keeps running.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Callable, TextIO

from .bytecode import (
    ABS,
    ADD,
    CALL,
    CALL_INDIRECT,
    CONCAT,
    DUP,
    EQ,
    GE,
    GT,
    HALT,
    I32_MAX,
    I32_MIN,
    INDEX_GET,
    INDEX_SET,
    INPUT,
    INT_TO_STR,
    JMP,
    JNZ,
    JZ,
    LE,
    LEN,
    LOAD_GLOBAL,
    LOAD_U16,
    LT,
    MAX,
    MAX_FRAMES,
    MAX_SLOTS,
    MAX_STACK,
    MAX_STEPS,
    MIN,
    MUL,
    NE,
    NEW_ARRAY,
    NEW_OBJECT,
    NOT,
    POP,
    PRINT,
    PUSH_I32,
    PUSH_NULL,
    PUSH_STR,
    RET,
    STORE_GLOBAL,
    STORE_U16,
    STR_LEN,
    STR_AT,
    STR_SLICE,
    STR_TO_INT,
    SUB,
    FusionBytecodeError,
    _read_i32,
    _read_u16,
    decode_instructions,
)
from .errors import FusionRuntimeError
from .lexer import normalize_digits

Value = int | str | list["Value"] | dict[str, "Value"] | None

HEADER = b"FUS2"
LEGACY_HEADER = b"FUS1"


class FusionVMError(FusionRuntimeError):
    """The bytecode is malformed or violates the FUS2 machine contract."""


def _type_name(value: Value) -> str:
    if value is None:
        return "null"
    if type(value) is int:
        return "int"
    if type(value) is str:
        return "string"
    if type(value) is list:
        return "array"
    if type(value) is dict:
        return "object"
    return type(value).__name__


def _truthy(value: Value) -> bool:
    if value is None:
        return False
    if type(value) is int:
        return value != 0
    if type(value) in (str, list, dict):
        return len(value) > 0
    return False


def _text(value: Value) -> str:
    if value is None:
        return "null"
    if type(value) is int:
        return str(value)
    if type(value) is str:
        return value
    if type(value) is list:
        return "[" + ", ".join(_text(x) for x in value) + "]"
    if type(value) is dict:
        return "{" + ", ".join(f"\"{k}\": {_text(v)}" for k, v in value.items()) + "}"
    return str(value)


def run_bytecode(
    data: bytes,
    output: TextIO | None = None,
    trace: Callable[[int, str], None] | None = None,
    max_steps: int = MAX_STEPS,
) -> None:
    """Run *data* and write ``print`` results to *output*."""
    stream = output if output is not None else sys.stdout
    try:
        decoded = decode_instructions(data)
    except FusionBytecodeError as exc:
        raise FusionVMError(exc.message) from exc

    code = decoded.code
    lines = decoded.lines

    def line_for(offset: int) -> int | None:
        line = None
        for start, value in lines:
            if start > offset:
                break
            line = value
        return line

    position = 0
    steps = 0
    stack: list[Value] = []
    frames: list[list[object]] = [[0, []]]  # [return pc, slots]
    trace_lines = {}
    if trace is not None:
        for instruction in decoded.instructions:
            operands = " ".join(str(item) for item in instruction.operands)
            trace_lines[instruction.offset] = (
                f"{instruction.mnemonic} {operands}".strip()
            )

    def fail(message: str) -> None:
        line = line_for(position)
        if line is None:
            raise FusionVMError(message)
        raise FusionVMError(f"line {line}: {message}")

    def read_u16() -> int:
        nonlocal position
        value, position = _read_u16(code, position)
        return value

    def read_i32() -> int:
        nonlocal position
        value, position = _read_i32(code, position)
        return value

    def pop() -> Value:
        if not stack:
            fail("stack underflow")
        return stack.pop()

    def push(value: Value) -> None:
        if len(stack) >= MAX_STACK:
            fail("stack overflow")
        stack.append(value)

    def checked(value: int) -> int:
        if not I32_MIN <= value <= I32_MAX:
            fail("signed int32 overflow")
        return value

    def slots() -> list[Value]:
        return frames[-1][1]  # type: ignore[return-value]

    def store(slot: int, value: Value) -> None:
        current = slots()
        if slot > len(current):
            fail("slots must be contiguous")
        if slot == len(current):
            if len(current) >= MAX_SLOTS:
                fail("too many slots")
            current.append(value)
        else:
            current[slot] = value

    while True:
        steps += 1
        if steps > max_steps:
            fail("instruction limit exceeded")
        if position >= len(code):
            fail("missing HALT")
        offset = position
        opcode = code[position]
        position += 1

        if trace is not None:
            trace(offset, trace_lines.get(offset, "?"))

        if opcode == HALT:
            if len(frames) != 1:
                fail("HALT inside a function")
            # FUS2 appends function chunks after the main chunk, so bytes after
            # HALT are expected there.  Legacy FUS1 has no functions.
            if decoded.format == "FUS1" and position != len(code):
                fail("trailing bytes after HALT")
            if stack:
                fail("nonempty stack at HALT")
            return
        if opcode == PUSH_I32:
            push(read_i32())
        elif opcode == PUSH_NULL:
            push(None)
        elif opcode == ADD:
            right = pop()
            left = pop()
            if type(left) is int and type(right) is int:
                push(checked(left + right))
            elif isinstance(left, str) and isinstance(right, str):
                push(left + right)
            else:
                fail(f"cannot add {_type_name(left)} and {_type_name(right)}")
        elif opcode == SUB:
            right = pop()
            left = pop()
            if type(left) is not int or type(right) is not int:
                fail("'-' needs two integers")
            push(checked(left - right))
        elif opcode == MUL:
            right = pop()
            left = pop()
            if type(left) is not int or type(right) is not int:
                fail("'*' needs two integers")
            push(checked(left * right))
        elif opcode == PRINT:
            stream.write(_text(pop()) + "\n")
            stream.flush()
        elif opcode == INPUT:
            prompt = _text(pop())
            if prompt:
                stream.write(prompt)
                stream.flush()
            try:
                line = sys.stdin.readline()
            except (OSError, EOFError):
                line = ""
            if line == "" or line is None:
                push(None)
            else:
                if line.endswith("\n"):
                    line = line[:-1]
                if line.endswith("\r"):
                    line = line[:-1]
                push(line)
        elif opcode == LOAD_U16:
            slot = read_u16()
            current = slots()
            if slot >= len(current):
                fail("slot does not exist")
            push(current[slot])
        elif opcode == STORE_U16:
            # Append the next slot, or update a re-declared loop body slot.
            slot = read_u16()
            store(slot, pop())
        elif opcode == LOAD_GLOBAL:
            slot = read_u16()
            global_frame = frames[0][1]  # type: ignore[index]
            if slot >= len(global_frame):
                fail("global slot does not exist")
            push(global_frame[slot])
        elif opcode == STORE_GLOBAL:
            slot = read_u16()
            value = pop()
            global_frame = frames[0][1]  # type: ignore[index]
            if slot > len(global_frame):
                fail("global slots must be contiguous")
            if slot == len(global_frame):
                global_frame.append(value)
            else:
                global_frame[slot] = value
        elif opcode in (JMP, JZ, JNZ):
            target = read_i32() - decoded.jump_base
            if target < 0 or target >= len(code):
                fail("jump target is outside the bytecode")
            take = opcode == JMP
            if opcode == JZ:
                take = not _truthy(pop())
            elif opcode == JNZ:
                take = _truthy(pop())
            if take:
                position = target
        elif opcode in (EQ, NE, LT, LE, GT, GE):
            right = pop()
            left = pop()
            if opcode == EQ:
                result = left == right
            elif opcode == NE:
                result = left != right
            else:
                if type(left) is not type(right) or type(left) not in (int, str):
                    fail(f"cannot compare {_type_name(left)} and {_type_name(right)}")
                if opcode == LT:
                    result = left < right
                elif opcode == LE:
                    result = left <= right
                elif opcode == GT:
                    result = left > right
                else:
                    result = left >= right
            push(1 if result else 0)
        elif opcode == NOT:
            push(1 if not _truthy(pop()) else 0)
        elif opcode == DUP:
            if not stack:
                fail("stack underflow")
            push(stack[-1])
        elif opcode == POP:
            pop()
        elif opcode == CALL:
            target = read_i32() - decoded.jump_base
            if position >= len(code):
                fail("truncated bytecode")
            argc = code[position]
            position += 1
            if target < 0 or target >= len(code):
                fail("call target is outside the bytecode")
            if len(frames) >= MAX_FRAMES:
                fail("call stack overflow")
            args: list[Value] = []
            for _ in range(argc):
                args.append(pop())
            args.reverse()
            frames[-1][0] = position
            frames.append([target, args])
            position = target
        elif opcode == CALL_INDIRECT:
            if position >= len(code):
                fail("truncated bytecode")
            argc = code[position]
            position += 1
            target = pop()
            if type(target) is not int:
                fail("call target must be an integer function reference")
            if target >= 0:
                fail("call target must be a function reference")
            target = -target - 1
            if target >= len(code):
                fail("call target is outside the bytecode")
            if len(frames) >= MAX_FRAMES:
                fail("call stack overflow")
            args = []
            for _ in range(argc):
                args.append(pop())
            args.reverse()
            frames[-1][0] = position
            frames.append([target, args])
            position = target
        elif opcode == RET:
            value = pop()
            if len(frames) == 1:
                fail("RET outside a function")
            frames.pop()
            position = frames[-1][0]  # type: ignore[assignment]
            push(value)
        elif opcode == PUSH_STR:
            length = read_u16()
            if position + length > len(code):
                fail("truncated string literal")
            push(code[position:position + length].decode("utf-8"))
            position += length
        elif opcode == CONCAT:
            right = pop()
            left = pop()
            push(_text(left) + _text(right))
        elif opcode == STR_LEN:
            s = pop()
            if type(s) is not str:
                fail("len needs a string")
            push(len(s))
        elif opcode == STR_AT:
            idx = pop()
            s = pop()
            if type(idx) is not int or type(s) is not str:
                fail("index needs an integer and a string")
            if idx < 0 or idx >= len(s):
                fail("index out of range")
            push(s[idx])
        elif opcode == STR_SLICE:
            end = pop()
            start = pop()
            s = pop()
            if type(start) is not int or type(end) is not int or type(s) is not str:
                fail("slice needs two integers and a string")
            if start < 0 or end > len(s) or start > end:
                fail("slice out of range")
            push(s[start:end])
        elif opcode == NEW_ARRAY:
            count = read_u16()
            items = []
            for _ in range(count):
                items.insert(0, pop())
            push(items)
        elif opcode == NEW_OBJECT:
            count = read_u16()
            pairs_list = []
            for _ in range(count):
                val = pop()
                key = pop()
                if type(key) is not str:
                    fail("object key must be a string")
                pairs_list.append((key, val))
            pairs_list.reverse()
            pairs = {}
            for key, val in pairs_list:
                pairs[key] = val
            push(pairs)
        elif opcode == INDEX_GET:
            key = pop()
            obj = pop()
            if type(obj) is str:
                if type(key) is not int or key < 0 or key >= len(obj):
                    fail("string index needs integer in range")
                push(obj[key])
            elif type(obj) is list:
                if type(key) is not int or key < 0 or key >= len(obj):
                    fail("array index needs integer in range")
                push(obj[key])
            elif type(obj) is dict:
                if key not in obj:
                    fail("key not found in object")
                push(obj[key])
            else:
                fail("index-get needs a string, array, or object")
        elif opcode == INDEX_SET:
            val = pop()
            key = pop()
            obj = pop()
            if type(obj) is str:
                fail("cannot set index on a string (immutable)")
            elif type(obj) is list:
                if type(key) is not int or key < 0 or key >= len(obj):
                    fail("array index needs integer in range")
                obj[key] = val
                push(val)
            elif type(obj) is dict:
                if type(key) is not str:
                    fail("object key must be a string")
                obj[key] = val
                push(val)
            else:
                fail("index-set needs a list or object")
        elif opcode == LEN:
            obj = pop()
            if type(obj) is str or type(obj) is list or type(obj) is dict:
                push(len(obj))
            else:
                fail("len needs a string, array, or object")
        elif opcode == INT_TO_STR:
            v = pop()
            if type(v) is not int:
                fail("str needs an integer")
            push(str(v))
        elif opcode == STR_TO_INT:
            s = pop()
            if type(s) is not str:
                fail("int needs a string")
            try:
                push(int(normalize_digits(s.strip())))
            except ValueError:
                fail("invalid integer")
        elif opcode == ABS:
            value = pop()
            if type(value) is not int:
                fail("abs needs an integer")
            push(checked(abs(value)))
        elif opcode == MIN:
            right = pop()
            left = pop()
            if type(left) is not int or type(right) is not int:
                fail("min needs two integers")
            push(left if left <= right else right)
        elif opcode == MAX:
            right = pop()
            left = pop()
            if type(left) is not int or type(right) is not int:
                fail("max needs two integers")
            push(left if left >= right else right)
        else:
            fail(f"unknown opcode {opcode}")


def run_file(
    path: Path,
    output: TextIO | None = None,
    trace: Callable[[int, str], None] | None = None,
) -> None:
    try:
        data = path.read_bytes()
    except OSError as exc:
        raise FusionVMError(f"cannot read {path}: {exc}") from exc
    run_bytecode(data, output=output, trace=trace)

