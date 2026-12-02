"""Errors raised by the Fusion lexer, parser and interpreter."""

from __future__ import annotations


class FusionError(Exception):
    """Base class for every error the language reports to a user."""

    def __init__(self, message: str, line: int | None = None, column: int | None = None):
        super().__init__(message)
        self.message = message
        self.line = line
        self.column = column

    def __str__(self) -> str:
        if self.line is None:
            return self.message
        if self.column is None:
            return f"line {self.line}: {self.message}"
        return f"line {self.line}, column {self.column}: {self.message}"


class FusionSyntaxError(FusionError):
    """The source could not be tokenized or parsed."""


class FusionRuntimeError(FusionError):
    """A parsed program failed while running."""
