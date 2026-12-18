"""Tokenizer for Fusion.

Fusion accepts comments in both styles (``#`` and ``//``), optional semicolons,
and keywords from both Python and JavaScript. Whitespace, including newlines,
is not significant: braces delimit blocks, and statements are separated by
their grammar rather than by indentation.
"""

from __future__ import annotations

from dataclasses import dataclass
import re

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

# Unicode superscript and subscript digits carry values like ASCII digits.
# The lexer accepts them in number literals and normalises them before int()
# or float() sees the text.
SUPERSCRIPT_ORDER = "⁰¹²³⁴⁵⁶⁷⁸⁹"
SUBSCRIPT_ORDER = "₀₁₂₃₄₅₆₇₈₉"
SUPERSCRIPT_DIGITS = dict(zip(SUPERSCRIPT_ORDER, "0123456789"))
SUBSCRIPT_DIGITS = dict(zip(SUBSCRIPT_ORDER, "0123456789"))
UNICODE_DIGITS = {**SUPERSCRIPT_DIGITS, **SUBSCRIPT_DIGITS}
ASCII_DIGITS = set("0123456789")
DIGIT_CHARS = ASCII_DIGITS | set(UNICODE_DIGITS)
INTEGER_TEXT = re.compile(r"[+-]?[0-9]+")
FLOAT_TEXT = re.compile(
    r"[+-]?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?"
)


def _is_digit(char: str) -> bool:
    return bool(char) and char in DIGIT_CHARS


def _is_identifier_start(char: str) -> bool:
    return bool(char) and (char.isalpha() or char == "_")


def _is_identifier_part(char: str) -> bool:
    return bool(char) and (char.isalpha() or char in DIGIT_CHARS or char == "_")


def normalize_digits(text: str) -> str:
    """Normalise accepted digits to ASCII and reject other decimal digits."""
    chars: list[str] = []
    for char in text:
        if char in UNICODE_DIGITS:
            chars.append(UNICODE_DIGITS[char])
        elif char.isdecimal() and char not in ASCII_DIGITS:
            raise ValueError(f"unsupported digit {char!r}")
        else:
            chars.append(char)
    return "".join(chars)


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
            elif _is_digit(ch) or (ch == "." and _is_digit(self._peek(1))):
                tokens.append(self._number())
            elif ch in "\"'":
                tokens.append(self._string())
            elif _is_identifier_start(ch):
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

        if normalize_digits(self._peek()) == "0" and self._peek(1) and self._peek(1) in "xX":
            self._advance()
            self._advance()
            if not (
                _is_digit(self._peek())
                or (self._peek() and self._peek().lower() in "abcdef")
            ):
                self._error("expected hexadecimal digits after 0x")
            while _is_digit(self._peek()) or (
                self._peek() and self._peek().lower() in "abcdef"
            ):
                self._advance()
            text = self.source[start:self.pos]
            return Token("NUMBER", int(normalize_digits(text), 16), line, column)

        while _is_digit(self._peek()):
            self._advance()

        is_float = False
        if self._peek() == "." and _is_digit(self._peek(1)):
            is_float = True
            self._advance()
            while _is_digit(self._peek()):
                self._advance()

        if self._peek() and self._peek() in "eE":
            is_float = True
            self._advance()
            if self._peek() and self._peek() in "+-":
                self._advance()
            if not _is_digit(self._peek()):
                self._error("expected an exponent after e")
            while _is_digit(self._peek()):
                self._advance()

        text = self.source[start:self.pos]
        normalized = normalize_digits(text)
        try:
            value = float(normalized) if is_float else int(normalized)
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
        while _is_identifier_part(self._peek()):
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
