#!/usr/bin/env python3
"""Run ByteOS from a repository checkout or an installed copy."""

from __future__ import annotations

import sys
from pathlib import Path

here = Path(__file__).resolve().parent
if (here / "fusion" / "byteos.py").is_file():
    root = here
elif (here.parent / "fusion" / "byteos.py").is_file():
    root = here.parent
else:
    root = here
if str(root) not in sys.path:
    sys.path.insert(0, str(root))

from fusion.byteos import main  # noqa: E402

if __name__ == "__main__":
    raise SystemExit(main())
