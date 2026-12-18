"""Execute FUS2 bytecode in Python.

The compiler and this VM are deliberately small: signed 32-bit integers,
strings, and fixed-width 16-bit slots.  The native runners in
``fusion/native`` and the Bun runner in ``fusion/js`` implement the same wire
format, described in ``fusion/bytecode.py``.  Legacy ``FUS1`` files are still
accepted so bytecode produced before the versioned format keeps running.  Every
file is strictly validated before execution; a malformed file raises
``FusionVMError`` without running any instruction.
"""

from __future__ import annotations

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
    JMP,
    JNZ,
    JZ,
    LE,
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
    NOT,
    POP,
    PRINT,
    PUSH_I32,
    PUSH_STR,
    RET,
    STORE_U16,
    SUB,
    _read_i32,
    _read_u16,
    analyze_bytecode,
)
from .errors import FusionRuntimeError

Value = int | str

HEADER = b"FUS2"
LEGACY_HEADER = b"FUS1"


class FusionVMError(FusionRuntimeError):
    """The bytecode is malformed or violates the FUS2 machine contract."""


def _type_name(value: Value) -> str:
    return "int" if type(value) is int else "string"


def _truthy(value: Value) -> bool:
    if type(value) is int:
        return value != 0
    return len(value) > 0


def _text(value: Value) -> str:
    return str(value) if type(value) is int else value


def run_bytecode(
    data: bytes,
    output: TextIO | None = None,
    trace: Callable[[int, str], None] | None = None,
    max_steps: int = MAX_STEPS,
) -> None:
    """Run *data* and write ``print`` results to *output*."""
    stream = output if output is not None else sys.stdout
    validation = analyze_bytecode(data)
    if validation.problems:
        raise FusionVMError(validation.problems[0])
    decoded = validation.decoded
    assert decoded is not None
    entries = validation.entries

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
                if type(left) is not type(right):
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
            if target not in entries:
                fail("call target is not a function entry")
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
            if target not in entries:
                fail("call target is not a function entry")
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

