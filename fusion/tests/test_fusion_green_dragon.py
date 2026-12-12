from __future__ import annotations

import io
from pathlib import Path
import unittest

from fusion import run_source


class GreenDragonTest(unittest.TestCase):
    def test_example_runs_and_reaches_a_deterministic_end(self) -> None:
        source = (
            Path(__file__).resolve().parents[1]
            / "examples"
            / "green_dragon.fusion"
        ).read_text(encoding="utf-8")
        output = io.StringIO()
        run_source(source, output=output)
        text = output.getvalue()

        self.assertIn("THE GREEN DRAGON", text)
        self.assertIn("Aria the ranger draws her bow.", text)
        self.assertIn("The Green Dragon falls. Emberfield is safe.", text)
        self.assertIn("Rounds fought:", text)
        self.assertNotIn("stalemate", text)


if __name__ == "__main__":
    unittest.main()
