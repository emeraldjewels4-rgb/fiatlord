"""Tokenizer for Fusion.

Fusion accepts comments in both styles (``#`` and ``//``), optional semicolons,
and keywords from both Python and JavaScript. Whitespace, including newlines,
is not significant: braces delimit blocks, and statements are separated by
their grammar rather than by indentation.
"""

from __future__ import annotations

from dataclasses import dataclass

from .errors import FusionSyntaxError

KEYWORDS = {
    "let",
    "const",
    "var",
    "def",
    "fn",
    "function",
    "return",
    "if",
    "elif",
    "else",
    "while",
    "for",
    "in",
    "import",
    "break",
    "continue",
    "true",
    "false",
    "null",
    "nil",
    "and",
    "or",
    "not",
}

# Longest first so ``**=`` is one token rather than ``**`` followed by ``=``.
MULTI_CHAR = (
    "**=",
    "==",
    "!=",
    "<=",
    ">=",
    "&&",
    "||",
    "+=",
    "-=",
    "*=",
    "/=",
    "%=",
    "**",
)

SINGLE_CHAR = set("+-*/%=<>!(){}[],;:.")


@dataclass(frozen=True)
class Token:
    type: str
    value: object
    line: int
    column: int


class Lexer:
    def __init__(self, source: str):
        self.source = source
        self.pos = 0
        self.line = 1
        self.column = 1

    def tokenize(self) -> list[Token]:
        tokens: list[Token] = []
        while not self._at_end():
            ch = self._peek()

            if ch in " \t\r":
                self._advance()
            elif ch == "\n":
                self._advance()
            elif ch == "#" or (ch == "/" and self._peek(1) == "/"):
                self._skip_line_comment()
            elif ch == "/" and self._peek(1) == "*":
                self._skip_block_comment()
            elif ch.isdigit() or (ch == "." and self._peek(1).isdigit()):
                tokens.append(self._number())
            elif ch in "\"'":
                tokens.append(self._string())
            elif ch.isalpha() or ch == "_":
                tokens.append(self._identifier())
            else:
                tokens.append(self._operator())

        tokens.append(Token("EOF", None, self.line, self.column))
        return tokens

    # Helpers -----------------------------------------------------------------

    def _at_end(self) -> bool:
        return self.pos >= len(self.source)

    def _peek(self, offset: int = 0) -> str:
        index = self.pos + offset
        return self.source[index] if index < len(self.source) else ""

    def _advance(self) -> str:
        ch = self.source[self.pos]
        self.pos += 1
        if ch == "\n":
            self.line += 1
            self.column = 1
        else:
            self.column += 1
        return ch

    def _error(self, message: str) -> None:
        raise FusionSyntaxError(message, self.line, self.column)

    # Trivia ------------------------------------------------------------------

    def _skip_line_comment(self) -> None:
        while not self._at_end() and self._peek() != "\n":
            self._advance()

    def _skip_block_comment(self) -> None:
        start_line, start_column = self.line, self.column
        self._advance()  # /
        self._advance()  # *
        while not self._at_end():
            if self._peek() == "*" and self._peek(1) == "/":
                self._advance()
                self._advance()
                return
            self._advance()
        raise FusionSyntaxError("unterminated block comment", start_line, start_column)

    # Tokens ------------------------------------------------------------------

    def _number(self) -> Token:
        start = self.pos
        line, column = self.line, self.column

        if self._peek() == "0" and self._peek(1) and self._peek(1) in "xX":
            self._advance()
            self._advance()
            if not (
                self._peek().isdigit()
                or (self._peek() and self._peek().lower() in "abcdef")
            ):
                self._error("expected hexadecimal digits after 0x")
            while self._peek().isdigit() or (
                self._peek() and self._peek().lower() in "abcdef"
            ):
                self._advance()
            text = self.source[start:self.pos]
            return Token("NUMBER", int(text, 16), line, column)

        while self._peek().isdigit():
            self._advance()

        is_float = False
        if self._peek() == "." and self._peek(1).isdigit():
            is_float = True
            self._advance()
            while self._peek().isdigit():
                self._advance()

        if self._peek() and self._peek() in "eE":
            is_float = True
            self._advance()
            if self._peek() and self._peek() in "+-":
                self._advance()
            if not self._peek().isdigit():
                self._error("expected an exponent after e")
            while self._peek().isdigit():
                self._advance()

        text = self.source[start:self.pos]
        try:
            value = float(text) if is_float else int(text)
        except ValueError:
            self._error(f"invalid number {text!r}")
        return Token("NUMBER", value, line, column)

    def _string(self) -> Token:
        quote = self._advance()
        line, column = self.line, self.column - 1
        chars: list[str] = []

        while not self._at_end() and self._peek() != quote:
            ch = self._advance()
            if ch == "\n":
                self._error("unterminated string")
            if ch != "\\":
                chars.append(ch)
                continue

            if self._at_end():
                self._error("unterminated escape sequence")
            escape = self._advance()
            simple = {
                "n": "\n",
                "t": "\t",
                "r": "\r",
                "0": "\0",
                "\\": "\\",
                "\"": "\"",
                "'": "'",
            }
            if escape in simple:
                chars.append(simple[escape])
            elif escape == "u":
                digits = ""
                for _ in range(4):
                    if not self._peek() or self._peek().lower() not in "0123456789abcdef":
                        self._error("expected four hex digits after \\u")
                    digits += self._advance()
                chars.append(chr(int(digits, 16)))
            else:
                self._error(f"unknown escape sequence \\{escape}")

        if self._at_end():
            self._error("unterminated string")
        self._advance()  # closing quote
        return Token("STRING", "".join(chars), line, column)

    def _identifier(self) -> Token:
        start = self.pos
        line, column = self.line, self.column
        while self._peek().isalnum() or self._peek() == "_":
            self._advance()
        text = self.source[start:self.pos]
        token_type = text if text in KEYWORDS else "IDENT"
        return Token(token_type, text, line, column)

    def _operator(self) -> Token:
        line, column = self.line, self.column
        for operator in MULTI_CHAR:
            if self.source.startswith(operator, self.pos):
                for _ in operator:
                    self._advance()
                return Token(operator, operator, line, column)

        ch = self._peek()
        if ch in SINGLE_CHAR:
            self._advance()
            return Token(ch, ch, line, column)
        self._error(f"unexpected character {ch!r}")
        raise AssertionError("unreachable")
