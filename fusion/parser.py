"""Recursive-descent parser for Fusion."""

from __future__ import annotations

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
from .errors import FusionSyntaxError
from .lexer import Token

ASSIGN_OPS = {"=", "+=", "-=", "*=", "/=", "%=", "**="}


class Parser:
    def __init__(self, tokens: list[Token]):
        self.tokens = tokens
        self.pos = 0

    # Token helpers -----------------------------------------------------------

    def _peek(self, offset: int = 0) -> Token:
        index = self.pos + offset
        if index >= len(self.tokens):
            return self.tokens[-1]
        return self.tokens[index]

    def _check(self, *types: str) -> bool:
        return self._peek().type in types

    def _advance(self) -> Token:
        token = self._peek()
        if token.type != "EOF":
            self.pos += 1
        return token

    def _match(self, *types: str) -> bool:
        if self._check(*types):
            self._advance()
            return True
        return False

    def _expect(self, type_: str, message: str | None = None) -> Token:
        if self._check(type_):
            return self._advance()
        token = self._peek()
        raise FusionSyntaxError(
            message or f"expected {type_!r}, found {token.type!r}",
            token.line,
            token.column,
        )

    def _error(self, message: str, token: Token | None = None) -> None:
        token = token or self._peek()
        raise FusionSyntaxError(message, token.line, token.column)

    # Program and statements --------------------------------------------------

    def parse(self) -> Program:
        body: list[Stmt] = []
        while not self._check("EOF"):
            if self._match(";"):
                continue
            start = self._peek()
            statement = self._statement()
            statement.line = start.line
            body.append(statement)
        return Program(body)

    def _statement(self) -> Stmt:
        if self._check("import"):
            return self._import_statement()
        if self._check("let", "const", "var"):
            return self._let_statement()
        if self._check("def", "fn", "function"):
            return self._function_declaration()
        if self._check("if"):
            return self._if_statement()
        if self._check("while"):
            return self._while_statement()
        if self._check("for"):
            return self._for_statement()
        if self._check("return"):
            return self._return_statement()
        if self._match("break"):
            self._match(";")
            return Break()
        if self._match("continue"):
            self._match(";")
            return Continue()
        if self._check("{"):
            return self._block()

        expr = self._expression()
        if self._check(*ASSIGN_OPS):
            op = self._advance().type
            if not isinstance(expr, (Identifier, Index, Member)):
                self._error("left side of assignment is not assignable")
            value = self._expression()
            self._match(";")
            return Assign(expr, op, value)

        self._match(";")
        return ExprStmt(expr)

    def _import_statement(self) -> Import:
        self._advance()
        if not self._check("STRING"):
            self._error("expected a quoted module path after 'import'")
        path = self._advance().value
        self._match(";")
        return Import(path)

    def _let_statement(self) -> Let:
        keyword = self._advance().type
        name = self._expect("IDENT", "expected a variable name after declaration")
        value = None
        if self._match("="):
            value = self._expression()
        self._match(";")
        return Let(name.value, value, const=keyword == "const")

    def _function_declaration(self) -> FunctionDecl:
        self._advance()  # def / fn / function
        name = self._expect("IDENT", "expected a function name")
        params = self._parameters()
        body = self._block()
        return FunctionDecl(name.value, params, body)

    def _parameters(self) -> list[str]:
        self._expect("(")
        params: list[str] = []
        if not self._check(")"):
            while True:
                param = self._expect("IDENT", "expected a parameter name")
                if param.value in params:
                    self._error(f"duplicate parameter {param.value!r}", param)
                params.append(param.value)
                if not self._match(","):
                    break
        self._expect(")")
        return params

    def _if_statement(self) -> If:
        self._advance()  # if
        condition = self._expression()
        then_block = self._block()
        branches = [(condition, then_block)]
        else_block: Block | None = None

        while True:
            if self._match("elif"):
                condition = self._expression()
                branches.append((condition, self._block()))
            elif self._check("else"):
                self._advance()
                if self._match("if"):
                    condition = self._expression()
                    branches.append((condition, self._block()))
                    continue
                else_block = self._block()
                break
            else:
                break

        return If(branches, else_block)

    def _while_statement(self) -> While:
        self._advance()
        condition = self._expression()
        return While(condition, self._block())

    def _for_statement(self) -> ForIn:
        self._advance()
        name = self._expect("IDENT", "expected a loop variable after 'for'")
        self._expect("in", "expected 'in' after the loop variable")
        iterable = self._expression()
        return ForIn(name.value, iterable, self._block())

    def _return_statement(self) -> Return:
        self._advance()
        value = None
        if not self._check(";", "}", "EOF"):
            value = self._expression()
        self._match(";")
        return Return(value)

    def _block(self) -> Block:
        self._expect("{")
        body: list[Stmt] = []
        while not self._check("}", "EOF"):
            if self._match(";"):
                continue
            start = self._peek()
            statement = self._statement()
            statement.line = start.line
            body.append(statement)
        self._expect("}", "expected '}' to close the block")
        return Block(body)

    # Expressions -------------------------------------------------------------

    def _expression(self) -> Expr:
        return self._or()

    def _or(self) -> Expr:
        expr = self._and()
        while self._check("||", "or"):
            op = self._advance().type
            expr = Logical(op, expr, self._and())
        return expr

    def _and(self) -> Expr:
        expr = self._equality()
        while self._check("&&", "and"):
            op = self._advance().type
            expr = Logical(op, expr, self._equality())
        return expr

    def _equality(self) -> Expr:
        expr = self._comparison()
        while self._check("==", "!="):
            op = self._advance().type
            expr = Binary(op, expr, self._comparison())
        return expr

    def _comparison(self) -> Expr:
        expr = self._term()
        while self._check("<", "<=", ">", ">="):
            op = self._advance().type
            expr = Binary(op, expr, self._term())
        return expr

    def _term(self) -> Expr:
        expr = self._factor()
        while self._check("+", "-"):
            op = self._advance().type
            expr = Binary(op, expr, self._factor())
        return expr

    def _factor(self) -> Expr:
        expr = self._power()
        while self._check("*", "/", "%"):
            op = self._advance().type
            expr = Binary(op, expr, self._power())
        return expr

    def _power(self) -> Expr:
        expr = self._unary()
        if self._match("**"):
            return Binary("**", expr, self._power())
        return expr

    def _unary(self) -> Expr:
        if self._check("!", "not"):
            self._advance()
            return Unary("not", self._unary())
        if self._match("-"):
            return Unary("-", self._unary())
        if self._match("+"):
            return Unary("+", self._unary())
        return self._postfix()

    def _postfix(self) -> Expr:
        expr = self._primary()
        while True:
            if self._match("("):
                args: list[Expr] = []
                if not self._check(")"):
                    while True:
                        args.append(self._expression())
                        if not self._match(","):
                            break
                self._expect(")", "expected ')' after arguments")
                expr = Call(expr, args)
            elif self._match("."):
                name = self._expect("IDENT", "expected a property name after '.'")
                expr = Member(expr, name.value)
            elif self._match("["):
                index = self._expression()
                self._expect("]", "expected ']' after index")
                expr = Index(expr, index)
            else:
                break
        return expr

    def _primary(self) -> Expr:
        if self._match("NUMBER", "STRING"):
            return Literal(self.tokens[self.pos - 1].value)
        if self._match("true"):
            return Literal(True)
        if self._match("false"):
            return Literal(False)
        if self._match("null", "nil"):
            return Literal(None)
        if self._match("IDENT"):
            return Identifier(self.tokens[self.pos - 1].value)
        if self._match("("):
            expr = self._expression()
            self._expect(")", "expected ')' after expression")
            return expr
        if self._check("["):
            return self._array_literal()
        if self._check("{"):
            return self._object_literal()
        if self._check("fn", "function"):
            return self._function_expression()

        token = self._peek()
        raise FusionSyntaxError(
            f"expected an expression, found {token.type!r}", token.line, token.column
        )

    def _array_literal(self) -> ArrayLiteral:
        self._expect("[")
        items: list[Expr] = []
        if not self._check("]"):
            while True:
                items.append(self._expression())
                if not self._match(","):
                    break
                if self._check("]"):
                    break
        self._expect("]", "expected ']' to close the array")
        return ArrayLiteral(items)

    def _object_literal(self) -> ObjectLiteral:
        self._expect("{")
        pairs: list[tuple[str, Expr]] = []
        if not self._check("}"):
            while True:
                key_token = self._advance()
                if key_token.type not in ("IDENT", "STRING", "NUMBER"):
                    raise FusionSyntaxError(
                        "expected a property name", key_token.line, key_token.column
                    )
                key = str(key_token.value)
                self._expect(":", "expected ':' after property name")
                pairs.append((key, self._expression()))
                if not self._match(","):
                    break
                if self._check("}"):
                    break
        self._expect("}", "expected '}' to close the object")
        return ObjectLiteral(pairs)

    def _function_expression(self) -> FunctionExpr:
        self._advance()  # fn / function
        name: str | None = None
        if self._check("IDENT") and self._peek(1).type == "(":
            name = self._advance().value
        params = self._parameters()
        body = self._block()
        return FunctionExpr(name, params, body)
