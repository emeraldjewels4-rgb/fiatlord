"""Abstract syntax tree for Fusion.

The tree is deliberately small: every node is a dataclass with no behaviour,
and the interpreter dispatches on the type. That keeps the parser readable and
makes it easy to add another backend later.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any


class Node:
    """Marker base class for every AST node."""


class Expr(Node):
    """Marker base class for expressions."""


class Stmt(Node):
    """Marker base class for statements."""


@dataclass
class Program(Node):
    body: list[Stmt] = field(default_factory=list)


# Expressions -----------------------------------------------------------------


@dataclass
class Literal(Expr):
    value: Any


@dataclass
class Identifier(Expr):
    name: str


@dataclass
class ArrayLiteral(Expr):
    items: list[Expr] = field(default_factory=list)


@dataclass
class ObjectLiteral(Expr):
    pairs: list[tuple[str, Expr]] = field(default_factory=list)


@dataclass
class Unary(Expr):
    op: str
    operand: Expr


@dataclass
class Binary(Expr):
    op: str
    left: Expr
    right: Expr


@dataclass
class Logical(Expr):
    op: str
    left: Expr
    right: Expr


@dataclass
class Call(Expr):
    callee: Expr
    args: list[Expr] = field(default_factory=list)


@dataclass
class Index(Expr):
    obj: Expr
    index: Expr


@dataclass
class Member(Expr):
    obj: Expr
    name: str


@dataclass
class FunctionExpr(Expr):
    name: str | None
    params: list[str]
    body: "Block"


# Statements ------------------------------------------------------------------


@dataclass
class Let(Stmt):
    name: str
    value: Expr | None
    const: bool = False


@dataclass
class Assign(Stmt):
    target: Expr
    op: str
    value: Expr


@dataclass
class ExprStmt(Stmt):
    expr: Expr


@dataclass
class Block(Stmt):
    body: list[Stmt] = field(default_factory=list)


@dataclass
class If(Stmt):
    branches: list[tuple[Expr, Block]] = field(default_factory=list)
    else_block: Block | None = None


@dataclass
class While(Stmt):
    condition: Expr
    body: Block


@dataclass
class ForIn(Stmt):
    name: str
    iterable: Expr
    body: Block


@dataclass
class FunctionDecl(Stmt):
    name: str
    params: list[str]
    body: Block


@dataclass
class Import(Stmt):
    path: str


@dataclass
class Return(Stmt):
    value: Expr | None


@dataclass
class Break(Stmt):
    pass


@dataclass
class Continue(Stmt):
    pass
