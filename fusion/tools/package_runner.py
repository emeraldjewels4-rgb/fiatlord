"""Smoke-test a built desktop runner and archive it with two FUS2 programs."""

import argparse
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("platform", choices=["linux-x64", "windows-x64"])
    parser.add_argument("outdir", type=Path)
    args = parser.parse_args()
    args.outdir.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=args.outdir) as temp:
        bundle = Path(temp).resolve()
        runner = bundle / ("fusion-runner" + args.binary.suffix)
        shutil.copy2(args.binary, runner)
        for example, name in [("polyglot", "hello"), ("byteos", "byteos")]:
            image = bundle / f"{name}.fbc"
            subprocess.run([sys.executable, "-m", "fusion", f"fusion/examples/{example}.fusion",
                            "--emit-bytecode", image], check=True)
            output = subprocess.run([runner, image], cwd=bundle, input="exit\n", text=True,
                                    capture_output=True, check=True, timeout=60).stdout
            if name == "hello" and output.strip() != "42":
                raise ValueError("FUS2 sample output differs from 42")
            if name == "byteos" and "ByteOS" not in output:
                raise ValueError("ByteOS failed its boot check")

        # Hand-encoded FUS1 program: PUSH_I32 7, PRINT, HALT.
        legacy = bundle / "legacy.fbc"
        legacy.write_bytes(b"FUS1\x01\x07\x00\x00\x00\x05\x00")
        if subprocess.check_output([runner, legacy], text=True, timeout=10).strip() != "7":
            raise ValueError("FUS1 compatibility check failed")
        legacy.unlink()
        archive_format = "zip" if args.platform == "windows-x64" else "gztar"
        shutil.make_archive(str(args.outdir / f"fusion-runner-{args.platform}"),
                            archive_format, root_dir=bundle)


if __name__ == "__main__":
    main()
