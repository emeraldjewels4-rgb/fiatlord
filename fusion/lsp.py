"""A minimal Language Server Protocol server for Fusion.

It speaks JSON-RPC over stdin/stdout with ``Content-Length`` framing and
publishes parser diagnostics.  It is intentionally small: completion, hover
and go-to-definition are not implemented yet, but the server answers the
lifecycle requests an editor sends, so it can be wired into an LSP client for
syntax checking.

Run it with ``python -m fusion lsp``.
"""

from __future__ import annotations

import json
import sys
from typing import BinaryIO

from .errors import FusionSyntaxError
from .lexer import Lexer
from .parser import Parser


def run_lsp(instream: BinaryIO | None = None, outstream: BinaryIO | None = None) -> int:
    input_stream = instream if instream is not None else sys.stdin.buffer
    output_stream = outstream if outstream is not None else sys.stdout.buffer
    documents: dict[str, str] = {}
    shutdown = False

    while True:
        message = _read_message(input_stream)
        if message is None:
            return 0
        method = message.get("method")
        request_id = message.get("id")

        if method == "initialize":
            _respond(
                output_stream,
                request_id,
                {
                    "capabilities": {
                        "textDocumentSync": 1,
                        "hoverProvider": False,
                        "definitionProvider": False,
                    },
                    "serverInfo": {"name": "fusion-lsp", "version": "0.2.0"},
                },
            )
            continue
        if method == "initialized":
            continue
        if method == "shutdown":
            shutdown = True
            _respond(output_stream, request_id, None)
            continue
        if method == "exit":
            return 0 if shutdown else 1
        if method in ("textDocument/didOpen", "textDocument/didChange", "textDocument/didSave"):
            params = message.get("params") or {}
            document = params.get("textDocument") or {}
            uri = document.get("uri")
            if not isinstance(uri, str):
                continue
            if method == "textDocument/didOpen":
                text = document.get("text", "")
            elif method == "textDocument/didSave":
                text = documents.get(uri, "")
            else:
                changes = params.get("contentChanges") or []
                text = changes[-1].get("text", "") if changes else documents.get(uri, "")
            documents[uri] = text
            _publish_diagnostics(output_stream, uri, text)
            continue
        if request_id is not None:
            _respond_error(output_stream, request_id, -32601, f"method not supported: {method}")


def _publish_diagnostics(output_stream: BinaryIO, uri: str, text: str) -> None:
    diagnostics = []
    try:
        Parser(Lexer(text).tokenize()).parse()
    except FusionSyntaxError as exc:
        diagnostics.append(
            {
                "range": {
                    "start": {
                        "line": max((exc.line or 1) - 1, 0),
                        "character": max((exc.column or 1) - 1, 0),
                    },
                    "end": {
                        "line": max((exc.line or 1) - 1, 0),
                        "character": max((exc.column or 1) - 1, 0) + 1,
                    },
                },
                "severity": 1,
                "source": "fusion",
                "message": exc.message,
            }
        )
    except RecursionError:
        diagnostics.append(
            {
                "range": {"start": {"line": 0, "character": 0}, "end": {"line": 0, "character": 1}},
                "severity": 1,
                "source": "fusion",
                "message": "source is too deeply nested",
            }
        )
    _write(
        output_stream,
        {
            "jsonrpc": "2.0",
            "method": "textDocument/publishDiagnostics",
            "params": {"uri": uri, "diagnostics": diagnostics},
        },
    )


def _read_message(stream: BinaryIO) -> dict | None:
    headers: dict[str, str] = {}
    while True:
        line = stream.readline()
        if not line:
            return None
        if line in (b"\r\n", b"\n"):
            break
        try:
            name, _, value = line.decode("ascii").partition(":")
        except UnicodeDecodeError:
            return None
        headers[name.strip().lower()] = value.strip()
    try:
        length = int(headers.get("content-length", "0"))
    except ValueError:
        return None
    if length <= 0:
        return None
    body = stream.read(length)
    if not body:
        return None
    try:
        message = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return None
    return message if isinstance(message, dict) else None


def _respond(stream: BinaryIO, request_id: object, result: object) -> None:
    _write(stream, {"jsonrpc": "2.0", "id": request_id, "result": result})


def _respond_error(stream: BinaryIO, request_id: object, code: int, message: str) -> None:
    _write(stream, {"jsonrpc": "2.0", "id": request_id, "error": {"code": code, "message": message}})


def _write(stream: BinaryIO, message: dict) -> None:
    body = json.dumps(message).encode("utf-8")
    header = f"Content-Length: {len(body)}\r\n\r\n".encode("ascii")
    stream.write(header)
    stream.write(body)
    stream.flush()
