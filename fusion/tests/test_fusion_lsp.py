import io
import json
import unittest

from fusion.lsp import run_lsp


def _frame(message: dict) -> bytes:
    body = json.dumps(message).encode("utf-8")
    return f"Content-Length: {len(body)}\r\n\r\n".encode("ascii") + body


def _read_frames(data: bytes) -> list[dict]:
    messages: list[dict] = []
    position = 0
    while position < len(data):
        header, _, rest = data[position:].partition(b"\r\n\r\n")
        if not header:
            break
        length = 0
        for line in header.split(b"\r\n"):
            name, _, value = line.decode("ascii").partition(":")
            if name.strip().lower() == "content-length":
                length = int(value.strip())
        body = rest[:length]
        messages.append(json.loads(body.decode("utf-8")))
        position += len(header) + 4 + length
    return messages


class FusionLspTest(unittest.TestCase):
    def _session(self, source: str) -> list[dict]:
        inp = io.BytesIO()
        inp.write(_frame({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}}))
        inp.write(
            _frame(
                {
                    "jsonrpc": "2.0",
                    "method": "textDocument/didOpen",
                    "params": {
                        "textDocument": {
                            "uri": "file:///demo.fusion",
                            "languageId": "fusion",
                            "version": 1,
                            "text": source,
                        }
                    },
                }
            )
        )
        inp.write(_frame({"jsonrpc": "2.0", "id": 2, "method": "shutdown", "params": None}))
        inp.write(_frame({"jsonrpc": "2.0", "method": "exit", "params": None}))
        inp.seek(0)
        out = io.BytesIO()
        self.assertEqual(run_lsp(inp, out), 0)
        return _read_frames(out.getvalue())

    def test_bad_source_publishes_one_diagnostic(self) -> None:
        responses = self._session("print(\n")
        notifications = [m for m in responses if m.get("method") == "textDocument/publishDiagnostics"]
        self.assertEqual(len(notifications), 1)
        self.assertEqual(len(notifications[0]["params"]["diagnostics"]), 1)

    def test_good_source_publishes_no_diagnostics(self) -> None:
        responses = self._session("print(1)\n")
        notifications = [m for m in responses if m.get("method") == "textDocument/publishDiagnostics"]
        self.assertEqual(len(notifications), 1)
        self.assertEqual(notifications[0]["params"]["diagnostics"], [])
