"""The shared bytecode corpus must pass on every available runner."""

from __future__ import annotations

import unittest

from fusion.tests.run_bytecode_corpus import (
    CORPUS_DIR,
    RUNNERS,
    check_runner,
    find_runner,
    load_manifest,
)


class BytecodeCorpusTest(unittest.TestCase):
    def test_manifest_lists_all_corpus_files_and_expectations(self) -> None:
        manifest = load_manifest()
        self.assertEqual(manifest["version"], 1)
        valid = manifest["valid"]
        invalid = manifest["invalid"]
        self.assertTrue(valid)
        self.assertTrue(invalid)

        listed = [case["file"] for case in valid + invalid]
        self.assertEqual(len(listed), len(set(listed)))
        on_disk = {
            path.relative_to(CORPUS_DIR).as_posix()
            for path in CORPUS_DIR.rglob("*.fbc")
        }
        self.assertEqual(set(listed), on_disk)

        for case in valid:
            self.assertIn("stdout", case)
            self.assertTrue((CORPUS_DIR / case["file"]).is_file(), case["file"])
        for case in invalid:
            self.assertTrue(case.get("error"), case["file"])
            self.assertTrue((CORPUS_DIR / case["file"]).is_file(), case["file"])

    def assert_runner_passes(self, name: str) -> None:
        runner = find_runner(name)
        if runner is None:
            self.skipTest(f"the {name} runner is not available")
        valid_count, invalid_count, failures = check_runner(name, runner, load_manifest())
        self.assertEqual(failures, [])
        self.assertGreater(valid_count, 0)
        self.assertGreater(invalid_count, 0)

    def test_python_runner_runs_the_shared_corpus(self) -> None:
        self.assert_runner_passes("python")

    def test_bun_runner_runs_the_shared_corpus(self) -> None:
        self.assert_runner_passes("bun")

    def test_cpp_runner_runs_the_shared_corpus(self) -> None:
        self.assert_runner_passes("cpp")

    def test_csharp_runner_runs_the_shared_corpus(self) -> None:
        self.assert_runner_passes("csharp")

    def test_visualbasic_runner_runs_the_shared_corpus(self) -> None:
        self.assert_runner_passes("visualbasic")


if __name__ == "__main__":
    unittest.main()
