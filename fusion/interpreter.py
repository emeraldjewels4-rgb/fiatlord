"""Tree-walking interpreter for Fusion."""

from __future__ import annotations

import json
import math
import sys
from dataclasses import dataclass
from typing import Any, TextIO

from .ast_nodes import (
    ArrayLiteral,
    Assign,
    Binary,
    Block,
    Break,
    Call,
    Continue,
    Expr,
    ExprStmt,
    ForIn,
    FunctionDecl,
    FunctionExpr,
    Identifier,
    If,
    Import,
    Index,
    Let,
    Literal,
    Logical,
    Member,
    ObjectLiteral,
    Program,
    Return,
    Stmt,
    Unary,
    While,
)
from .errors import FusionRuntimeError
from .lexer import FLOAT_TEXT, INTEGER_TEXT, Lexer, normalize_digits
from .parser import Parser


# Internal control-flow signals. They are exceptions so nested statements can
# unwind without every execute() method having to return a status object.
class _ReturnSignal(Exception):
    def __init__(self, value: Any):
        self.value = value


class _BreakSignal(Exception):
    pass


class _ContinueSignal(Exception):
    pass


class Environment:
    def __init__(self, parent: "Environment | None" = None):
        self.parent = parent
        self.values: dict[str, Any] = {}
        self.constants: set[str] = set()

    def define(self, name: str, value: Any, const: bool = False) -> None:
        if name in self.values and name in self.constants:
            raise FusionRuntimeError(f"cannot redeclare constant {name!r}")
        self.values[name] = value
        if const:
            self.constants.add(name)
        else:
            self.constants.discard(name)

    def get(self, name: str) -> Any:
        if name in self.values:
            return self.values[name]
        if self.parent is not None:
            return self.parent.get(name)
        raise FusionRuntimeError(f"undefined variable {name!r}")

    def assign(self, name: str, value: Any) -> None:
        if name in self.values:
            if name in self.constants:
                raise FusionRuntimeError(f"cannot reassign constant {name!r}")
            self.values[name] = value
            return
        if self.parent is not None:
            self.parent.assign(name, value)
            return
        raise FusionRuntimeError(f"undefined variable {name!r}")


@dataclass
class UserFunction:
    name: str | None
    params: list[str]
    body: Block
    closure: Environment


@dataclass
class BuiltinFunction:
    name: str
    function: Any


# Value formatting ------------------------------------------------------------


def format_value(value: Any, nested: bool = False) -> str:
    if value is None:
        return "null"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False) if nested else value
    if isinstance(value, float):
        if math.isnan(value):
            return "nan"
        if math.isinf(value):
            return "inf" if value > 0 else "-inf"
        return repr(value)
    if isinstance(value, int):
        return str(value)
    if isinstance(value, list):
        return "[" + ", ".join(format_value(item, True) for item in value) + "]"
    if isinstance(value, dict):
        pieces = [
            f"{json.dumps(str(key), ensure_ascii=False)}: {format_value(item, True)}"
            for key, item in value.items()
        ]
        return "{" + ", ".join(pieces) + "}"
    if isinstance(value, UserFunction):
        return f"<fn {value.name or 'anonymous'}>"
    if isinstance(value, BuiltinFunction):
        return f"<builtin {value.name}>"
    return str(value)


def is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def truthy(value: Any) -> bool:
    if value is None or value is False:
        return False
    if is_number(value):
        return value != 0
    if isinstance(value, (str, list, dict)):
        return len(value) > 0
    return True


def equals(left: Any, right: Any) -> bool:
    if isinstance(left, bool) != isinstance(right, bool):
        return False
    if isinstance(left, list) and isinstance(right, list):
        return len(left) == len(right) and all(
            equals(a, b) for a, b in zip(left, right)
        )
    if isinstance(left, dict) and isinstance(right, dict):
        return left.keys() == right.keys() and all(
            equals(left[key], right[key]) for key in left
        )
    return left == right


class Interpreter:
    def __init__(self, output: TextIO | None = None):
        self.output = output if output is not None else sys.stdout
        self.globals = Environment()
        for name, function in self._builtins().items():
            self.globals.define(name, function)

    def run(self, program: Program) -> None:
        # Function declarations are hoisted: a call before the textual `def`
        # works in both the interpreter and the bytecode compiler.
        for statement in program.body:
            if isinstance(statement, FunctionDecl):
                self.globals.define(
                    statement.name,
                    UserFunction(statement.name, statement.params, statement.body, self.globals),
                )
        try:
            self._execute_block(program.body, self.globals, scoped=False)
        except _ReturnSignal:
            raise FusionRuntimeError("'return' outside a function")
        except _BreakSignal:
            raise FusionRuntimeError("'break' outside a loop")
        except _ContinueSignal:
            raise FusionRuntimeError("'continue' outside a loop")

    # Statements --------------------------------------------------------------

    def _execute_block(
        self, statements: list[Stmt], env: Environment, scoped: bool = True
    ) -> None:
        scope = Environment(env) if scoped else env
        for statement in statements:
            self._execute(statement, scope)

    def _execute(self, statement: Stmt, env: Environment) -> None:
        if isinstance(statement, Import):
            from .modules import parse_file

            program = parse_file(statement.path)
            self._execute_block(program.body, env, scoped=False)
            return

        if isinstance(statement, Let):
            value = None if statement.value is None else self._evaluate(statement.value, env)
            env.define(statement.name, value, statement.const)
            return

        if isinstance(statement, Assign):
            self._assign(statement.target, statement.op, statement.value, env)
            return

        if isinstance(statement, ExprStmt):
            self._evaluate(statement.expr, env)
            return

        if isinstance(statement, Block):
            self._execute_block(statement.body, env)
            return

        if isinstance(statement, If):
            for condition, block in statement.branches:
                if truthy(self._evaluate(condition, env)):
                    self._execute_block(block.body, env)
                    return
            if statement.else_block is not None:
                self._execute_block(statement.else_block.body, env)
            return

        if isinstance(statement, While):
            while truthy(self._evaluate(statement.condition, env)):
                try:
                    self._execute_block(statement.body.body, env)
                except _ContinueSignal:
                    continue
                except _BreakSignal:
                    break
            return

        if isinstance(statement, ForIn):
            iterable = self._evaluate(statement.iterable, env)
            if isinstance(iterable, dict):
                items = list(iterable.keys())
            elif isinstance(iterable, (list, str)):
                items = list(iterable)
            else:
                raise FusionRuntimeError(
                    f"cannot iterate over {type_name(iterable)}"
                )
            for item in items:
                iteration = Environment(env)
                iteration.define(statement.name, item)
                try:
                    self._execute_block(statement.body.body, iteration)
                except _ContinueSignal:
                    continue
                except _BreakSignal:
                    break
            return

        if isinstance(statement, FunctionDecl):
            env.define(
                statement.name,
                UserFunction(statement.name, statement.params, statement.body, env),
            )
            return

        if isinstance(statement, Return):
            value = None if statement.value is None else self._evaluate(statement.value, env)
            raise _ReturnSignal(value)

        if isinstance(statement, Break):
            raise _BreakSignal()

        if isinstance(statement, Continue):
            raise _ContinueSignal()

        raise FusionRuntimeError(f"unknown statement {type(statement).__name__}")

    # Expressions -------------------------------------------------------------

    def _evaluate(self, expression: Expr, env: Environment) -> Any:
        if isinstance(expression, Literal):
            return expression.value

        if isinstance(expression, Identifier):
            return env.get(expression.name)

        if isinstance(expression, ArrayLiteral):
            return [self._evaluate(item, env) for item in expression.items]

        if isinstance(expression, ObjectLiteral):
            return {
                key: self._evaluate(value, env) for key, value in expression.pairs
            }

        if isinstance(expression, Unary):
            value = self._evaluate(expression.operand, env)
            if expression.op == "not":
                return not truthy(value)
            if expression.op == "-":
                if not is_number(value):
                    raise FusionRuntimeError(
                        f"unary '-' needs a number, got {type_name(value)}"
                    )
                return -value
            if expression.op == "+":
                if not is_number(value):
                    raise FusionRuntimeError(
                        f"unary '+' needs a number, got {type_name(value)}"
                    )
                return value
            raise FusionRuntimeError(f"unknown unary operator {expression.op!r}")

        if isinstance(expression, Logical):
            left = self._evaluate(expression.left, env)
            if expression.op in ("and", "&&"):
                return self._evaluate(expression.right, env) if truthy(left) else left
            return left if truthy(left) else self._evaluate(expression.right, env)

        if isinstance(expression, Binary):
            left = self._evaluate(expression.left, env)
            right = self._evaluate(expression.right, env)
            return self._binary(expression.op, left, right)

        if isinstance(expression, Call):
            callee = self._evaluate(expression.callee, env)
            args = [self._evaluate(arg, env) for arg in expression.args]
            return self._call(callee, args)

        if isinstance(expression, Index):
            obj = self._evaluate(expression.obj, env)
            index = self._evaluate(expression.index, env)
            return self._get_index(obj, index)

        if isinstance(expression, Member):
            obj = self._evaluate(expression.obj, env)
            return self._get_member(obj, expression.name)

        if isinstance(expression, FunctionExpr):
            closure = Environment(env) if expression.name is not None else env
            function = UserFunction(
                expression.name, expression.params, expression.body, closure
            )
            if expression.name is not None:
                closure.define(expression.name, function)
            return function

        raise FusionRuntimeError(f"unknown expression {type(expression).__name__}")

    # Operators ---------------------------------------------------------------

    def _binary(self, op: str, left: Any, right: Any) -> Any:
        if op == "+":
            if is_number(left) and is_number(right):
                try:
                    return left + right
                except OverflowError as exc:
                    raise FusionRuntimeError(f"numeric overflow: {exc}") from exc
            if isinstance(left, str) and isinstance(right, str):
                return left + right
            if isinstance(left, list) and isinstance(right, list):
                return left + right
            raise FusionRuntimeError(
                f"cannot add {type_name(left)} and {type_name(right)}"
            )

        if op in ("-", "*", "/", "%", "**"):
            if not (is_number(left) and is_number(right)):
                raise FusionRuntimeError(
                    f"operator {op!r} needs numbers, got {type_name(left)} and {type_name(right)}"
                )
            try:
                if op == "-":
                    return left - right
                if op == "*":
                    return left * right
                if op == "/":
                    if right == 0:
                        raise FusionRuntimeError("division by zero")
                    return left / right
                if op == "%":
                    if right == 0:
                        raise FusionRuntimeError("modulo by zero")
                    return left % right
                result = left**right
            except OverflowError as exc:
                raise FusionRuntimeError(f"numeric overflow: {exc}") from exc
            except (ValueError, ZeroDivisionError) as exc:
                raise FusionRuntimeError(f"invalid exponentiation: {exc}") from exc
            if isinstance(result, complex):
                raise FusionRuntimeError("exponentiation produced a complex number")
            return result

        if op == "==":
            return equals(left, right)
        if op == "!=":
            return not equals(left, right)
        if op in ("<", "<=", ">", ">="):
            if is_number(left) and is_number(right):
                pass
            elif isinstance(left, str) and isinstance(right, str):
                pass
            else:
                raise FusionRuntimeError(
                    f"cannot compare {type_name(left)} and {type_name(right)}"
                )
            if op == "<":
                return left < right
            if op == "<=":
                return left <= right
            if op == ">":
                return left > right
            return left >= right

        raise FusionRuntimeError(f"unknown operator {op!r}")

    # Assignment targets ------------------------------------------------------

    def _assign(self, target: Expr, op: str, value_expr: Expr, env: Environment) -> None:
        # Resolve the target once. Re-evaluating an index or member expression
        # for a compound assignment would run its side effects twice.
        if isinstance(target, Identifier):
            current = env.get(target.name) if op != "=" else None
            value = self._evaluate(value_expr, env)
            if op != "=":
                value = self._binary(op[:-1], current, value)
            env.assign(target.name, value)
            return

        if isinstance(target, Index):
            obj = self._evaluate(target.obj, env)
            index = self._evaluate(target.index, env)
            current = self._get_index(obj, index) if op != "=" else None
            value = self._evaluate(value_expr, env)
            if op != "=":
                value = self._binary(op[:-1], current, value)
            self._set_index(obj, index, value)
            return

        if isinstance(target, Member):
            obj = self._evaluate(target.obj, env)
            current = self._get_member(obj, target.name) if op != "=" else None
            value = self._evaluate(value_expr, env)
            if op != "=":
                value = self._binary(op[:-1], current, value)
            self._set_member(obj, target.name, value)
            return

        raise FusionRuntimeError("invalid assignment target")

    # Indexing and members ----------------------------------------------------

    def _get_index(self, obj: Any, index: Any) -> Any:
        if isinstance(obj, list):
            position = self._integer_index(index, len(obj), "list")
            return obj[position]
        if isinstance(obj, str):
            position = self._integer_index(index, len(obj), "string")
            return obj[position]
        if isinstance(obj, dict):
            key = self._dict_key(index)
            if key not in obj:
                raise FusionRuntimeError(f"object has no key {key!r}")
            return obj[key]
        raise FusionRuntimeError(f"cannot index {type_name(obj)}")

    def _set_index(self, obj: Any, index: Any, value: Any) -> None:
        if isinstance(obj, list):
            position = self._integer_index(index, len(obj), "list")
            obj[position] = value
            return
        if isinstance(obj, dict):
            obj[self._dict_key(index)] = value
            return
        if isinstance(obj, str):
            # Check the bound first, so a write below -length is reported as an
            # index error rather than as the separate immutability rule.
            self._integer_index(index, len(obj), "string")
            raise FusionRuntimeError("strings are immutable")
        raise FusionRuntimeError(f"cannot assign into {type_name(obj)}")

    def _integer_index(self, index: Any, length: int, kind: str) -> int:
        if not isinstance(index, int) or isinstance(index, bool):
            raise FusionRuntimeError(
                f"index must be an integer, got {type_name(index)}"
            )
        if index < -length or index >= length:
            raise FusionRuntimeError(
                f"index {index} is outside a {kind} of length {length}"
            )
        return index + length if index < 0 else index

    def _dict_key(self, index: Any) -> Any:
        try:
            hash(index)
        except TypeError:
            raise FusionRuntimeError(
                f"object key must be hashable, got {type_name(index)}"
            ) from None
        return index

    def _get_member(self, obj: Any, name: str) -> Any:
        if isinstance(obj, dict):
            if name not in obj:
                raise FusionRuntimeError(f"object has no property {name!r}")
            return obj[name]
        if isinstance(obj, list) and name == "length":
            return len(obj)
        if isinstance(obj, str) and name == "length":
            return len(obj)
        raise FusionRuntimeError(f"{type_name(obj)} has no property {name!r}")

    def _set_member(self, obj: Any, name: str, value: Any) -> None:
        if isinstance(obj, dict):
            obj[name] = value
            return
        raise FusionRuntimeError(f"cannot set a property on {type_name(obj)}")

    # Calls -------------------------------------------------------------------

    def _call(self, callee: Any, args: list[Any]) -> Any:
        if isinstance(callee, UserFunction):
            if len(args) != len(callee.params):
                raise FusionRuntimeError(
                    f"{callee.name or 'function'} expects {len(callee.params)} "
                    f"argument(s), got {len(args)}"
                )
            local = Environment(callee.closure)
            for name, value in zip(callee.params, args):
                local.define(name, value)
            try:
                self._execute_block(callee.body.body, local)
            except _ReturnSignal as signal:
                return signal.value
            except _BreakSignal:
                # A break belongs to a loop in this function body. Letting it
                # escape would silently break the caller's loop instead.
                raise FusionRuntimeError("'break' outside a loop") from None
            except _ContinueSignal:
                raise FusionRuntimeError("'continue' outside a loop") from None
            return None
        if isinstance(callee, BuiltinFunction):
            return callee.function(args)
        raise FusionRuntimeError(f"cannot call {type_name(callee)}")

    # Built-ins ---------------------------------------------------------------

    def _builtins(self) -> dict[str, BuiltinFunction]:
        def builtin(name: str, function: Any) -> BuiltinFunction:
            return BuiltinFunction(name, function)

        def need(
            name: str,
            args: list[Any],
            minimum: int,
            maximum: int | None = None,
            variadic: bool = False,
        ) -> None:
            if variadic:
                if len(args) < minimum:
                    raise FusionRuntimeError(
                        f"{name} expects at least {minimum} argument(s), got {len(args)}"
                    )
                return
            maximum = minimum if maximum is None else maximum
            if not minimum <= len(args) <= maximum:
                expected = str(minimum) if minimum == maximum else f"{minimum}-{maximum}"
                raise FusionRuntimeError(
                    f"{name} expects {expected} argument(s), got {len(args)}"
                )

        def do_print(args: list[Any]) -> None:
            self.output.write(" ".join(format_value(value) for value in args) + "\n")
            self.output.flush()
            return None

        def do_len(args: list[Any]) -> int:
            need("len", args, 1)
            value = args[0]
            if isinstance(value, (str, list, dict)):
                return len(value)
            raise FusionRuntimeError(f"len() does not accept {type_name(value)}")

        def do_range(args: list[Any]) -> list[int]:
            need("range", args, 1, 3)
            values = []
            for value in args:
                if not isinstance(value, int) or isinstance(value, bool):
                    raise FusionRuntimeError("range() arguments must be integers")
                values.append(value)
            if len(values) == 1:
                start, stop, step = 0, values[0], 1
            elif len(values) == 2:
                start, stop, step = values[0], values[1], 1
            else:
                start, stop, step = values
            if step == 0:
                raise FusionRuntimeError("range() step cannot be zero")
            try:
                return list(range(start, stop, step))
            except OverflowError as exc:
                raise FusionRuntimeError(f"range() is too large: {exc}") from exc

        def do_str(args: list[Any]) -> str:
            need("str", args, 1)
            return format_value(args[0])

        def do_int(args: list[Any]) -> int:
            need("int", args, 1)
            value = args[0]
            if isinstance(value, str):
                try:
                    normalized = normalize_digits(value)
                except ValueError as exc:
                    raise FusionRuntimeError(
                        f"cannot convert string to an integer: {exc}"
                    ) from None
                if not INTEGER_TEXT.fullmatch(normalized):
                    raise FusionRuntimeError(
                        "cannot convert string to an integer: expected optional sign "
                        "and ASCII digits"
                    )
                try:
                    return int(normalized, 10)
                except ValueError:
                    raise FusionRuntimeError(
                        "cannot convert string to an integer: value is out of range"
                    ) from None
            try:
                if isinstance(value, bool):
                    return 1 if value else 0
                if isinstance(value, (int, float)):
                    return int(value)
            except (ValueError, OverflowError):
                pass
            raise FusionRuntimeError(f"cannot convert {type_name(value)} to an integer")

        def do_float(args: list[Any]) -> float:
            need("float", args, 1)
            value = args[0]
            if isinstance(value, str):
                try:
                    normalized = normalize_digits(value)
                except ValueError as exc:
                    raise FusionRuntimeError(
                        f"cannot convert string to a number: {exc}"
                    ) from None
                if not FLOAT_TEXT.fullmatch(normalized):
                    raise FusionRuntimeError(
                        "cannot convert string to a number: expected optional sign, "
                        "ASCII digits, an optional fraction and an optional exponent"
                    )
                parsed = float(normalized)
                if not math.isfinite(parsed):
                    raise FusionRuntimeError(
                        "cannot convert string to a number: value is not finite"
                    )
                return parsed
            try:
                if isinstance(value, bool):
                    return 1.0 if value else 0.0
                if isinstance(value, (int, float)):
                    parsed = float(value)
                    if not math.isfinite(parsed):
                        raise FusionRuntimeError(
                            f"cannot convert {type_name(value)} to a number: value is not finite"
                        )
                    return parsed
            except (ValueError, OverflowError):
                pass
            raise FusionRuntimeError(f"cannot convert {type_name(value)} to a number")

        def do_bool(args: list[Any]) -> bool:
            need("bool", args, 1)
            return truthy(args[0])

        def do_type(args: list[Any]) -> str:
            need("type", args, 1)
            return type_name(args[0])

        def do_append(args: list[Any]) -> None:
            need("append", args, 2)
            target = args[0]
            if not isinstance(target, list):
                raise FusionRuntimeError("append() needs a list as its first argument")
            target.append(args[1])
            return None

        def do_pop(args: list[Any]) -> Any:
            need("pop", args, 1, 2)
            target = args[0]
            if not isinstance(target, list):
                raise FusionRuntimeError("pop() needs a list as its first argument")
            if not target:
                raise FusionRuntimeError("pop() cannot remove from an empty list")
            index = -1 if len(args) == 1 else args[1]
            if not isinstance(index, int) or isinstance(index, bool):
                raise FusionRuntimeError("pop() index must be an integer")
            position = index + len(target) if index < 0 else index
            if not 0 <= position < len(target):
                raise FusionRuntimeError(
                    f"pop() index {index} is outside a list of length {len(target)}"
                )
            return target.pop(position)

        def do_keys(args: list[Any]) -> list[Any]:
            need("keys", args, 1)
            if not isinstance(args[0], dict):
                raise FusionRuntimeError("keys() needs an object")
            return list(args[0].keys())

        def do_values(args: list[Any]) -> list[Any]:
            need("values", args, 1)
            if not isinstance(args[0], dict):
                raise FusionRuntimeError("values() needs an object")
            return list(args[0].values())

        def do_has(args: list[Any]) -> bool:
            need("has", args, 2)
            container, key = args
            if isinstance(container, dict):
                return self._dict_key(key) in container
            if isinstance(container, list):
                return any(equals(item, key) for item in container)
            if isinstance(container, str):
                return isinstance(key, str) and key in container
            raise FusionRuntimeError(f"has() does not accept {type_name(container)}")

        def do_join(args: list[Any]) -> str:
            need("join", args, 1, 2)
            items = args[0]
            if not isinstance(items, list):
                raise FusionRuntimeError("join() needs a list as its first argument")
            separator = "" if len(args) == 1 else args[1]
            if not isinstance(separator, str):
                raise FusionRuntimeError("join() separator must be a string")
            return separator.join(format_value(item) for item in items)

        def do_split(args: list[Any]) -> list[str]:
            need("split", args, 1, 2)
            text = args[0]
            if not isinstance(text, str):
                raise FusionRuntimeError("split() needs a string as its first argument")
            if len(args) == 1:
                return text.split()
            separator = args[1]
            if not isinstance(separator, str):
                raise FusionRuntimeError("split() separator must be a string")
            if separator == "":
                raise FusionRuntimeError("split() separator cannot be empty")
            return text.split(separator)

        def do_upper(args: list[Any]) -> str:
            need("upper", args, 1)
            if not isinstance(args[0], str):
                raise FusionRuntimeError("upper() needs a string")
            return args[0].upper()

        def do_lower(args: list[Any]) -> str:
            need("lower", args, 1)
            if not isinstance(args[0], str):
                raise FusionRuntimeError("lower() needs a string")
            return args[0].lower()

        def do_trim(args: list[Any]) -> str:
            need("trim", args, 1)
            if not isinstance(args[0], str):
                raise FusionRuntimeError("trim() needs a string")
            return args[0].strip()

        def do_abs(args: list[Any]) -> Any:
            need("abs", args, 1)
            if not is_number(args[0]):
                raise FusionRuntimeError("abs() needs a number")
            return abs(args[0])

        def do_sqrt(args: list[Any]) -> float:
            need("sqrt", args, 1)
            if not is_number(args[0]):
                raise FusionRuntimeError("sqrt() needs a number")
            if args[0] < 0:
                raise FusionRuntimeError("sqrt() needs a non-negative number")
            return math.sqrt(args[0])

        def do_floor(args: list[Any]) -> int:
            need("floor", args, 1)
            if not is_number(args[0]):
                raise FusionRuntimeError("floor() needs a number")
            return math.floor(args[0])

        def do_ceil(args: list[Any]) -> int:
            need("ceil", args, 1)
            if not is_number(args[0]):
                raise FusionRuntimeError("ceil() needs a number")
            return math.ceil(args[0])

        def do_slice(args: list[Any]) -> Any:
            need("slice", args, 2, 3)
            value = args[0]
            if not isinstance(value, (str, list)):
                raise FusionRuntimeError("slice() needs a string or a list")
            bounds = args[1:]
            for bound in bounds:
                if not isinstance(bound, int) or isinstance(bound, bool):
                    raise FusionRuntimeError("slice() bounds must be integers")
            return value[slice(*bounds)]

        def do_min(args: list[Any]) -> Any:
            need("min", args, 1, variadic=True)
            values = args[0] if len(args) == 1 and isinstance(args[0], list) else args
            if not values:
                raise FusionRuntimeError("min() needs at least one value")
            try:
                return min(values)
            except TypeError:
                raise FusionRuntimeError("min() values are not comparable") from None

        def do_max(args: list[Any]) -> Any:
            need("max", args, 1, variadic=True)
            values = args[0] if len(args) == 1 and isinstance(args[0], list) else args
            if not values:
                raise FusionRuntimeError("max() needs at least one value")
            try:
                return max(values)
            except TypeError:
                raise FusionRuntimeError("max() values are not comparable") from None

        def do_sum(args: list[Any]) -> Any:
            need("sum", args, 1)
            values = args[0]
            if not isinstance(values, list):
                raise FusionRuntimeError("sum() needs a list")
            if not all(is_number(value) for value in values):
                raise FusionRuntimeError("sum() needs a list of numbers")
            try:
                return sum(values)
            except OverflowError as exc:
                raise FusionRuntimeError(f"numeric overflow: {exc}") from exc

        return {
            "print": builtin("print", do_print),
            "len": builtin("len", do_len),
            "range": builtin("range", do_range),
            "str": builtin("str", do_str),
            "int": builtin("int", do_int),
            "float": builtin("float", do_float),
            "bool": builtin("bool", do_bool),
            "type": builtin("type", do_type),
            "append": builtin("append", do_append),
            "pop": builtin("pop", do_pop),
            "keys": builtin("keys", do_keys),
            "values": builtin("values", do_values),
            "has": builtin("has", do_has),
            "join": builtin("join", do_join),
            "split": builtin("split", do_split),
            "upper": builtin("upper", do_upper),
            "lower": builtin("lower", do_lower),
            "trim": builtin("trim", do_trim),
            "abs": builtin("abs", do_abs),
            "sqrt": builtin("sqrt", do_sqrt),
            "floor": builtin("floor", do_floor),
            "ceil": builtin("ceil", do_ceil),
            "slice": builtin("slice", do_slice),
            "min": builtin("min", do_min),
            "max": builtin("max", do_max),
            "sum": builtin("sum", do_sum),
        }


def type_name(value: Any) -> str:
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "boolean"
    if is_number(value):
        return "number"
    if isinstance(value, str):
        return "string"
    if isinstance(value, list):
        return "array"
    if isinstance(value, dict):
        return "object"
    if isinstance(value, (UserFunction, BuiltinFunction)):
        return "function"
    return type(value).__name__


def run_program(program: Program, output: TextIO | None = None) -> Interpreter:
    """Execute an already parsed program."""
    interpreter = Interpreter(output=output)
    interpreter.run(program)
    return interpreter


def run_source(source: str, output: TextIO | None = None) -> Interpreter:
    """Tokenize, parse and execute a Fusion program."""
    tokens = Lexer(source).tokenize()
    program = Parser(tokens).parse()
    return run_program(program, output=output)
