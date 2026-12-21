from __future__ import annotations

import io
from pathlib import Path
import re
import unittest

from fusion import run_source
from fusion.bytecode import compile_source, verify_bytecode
from fusion.tools import generate_solidarity as generator
from fusion.vm import run_bytecode

SOLIDITY_CONSTANT = re.compile(
    r'string public constant (VERSION|NUMBERS|SHAPES|DECIMALS|LEXICON) = "((?:[^"\\]|\\.)*)";'
)


def unescape_solidity(value: str) -> str:
    """Decode the escapes the generator writes into a Solidity string literal."""
    output: list[str] = []
    index = 0
    while index < len(value):
        char = value[index]
        if char != "\\" or index + 1 >= len(value):
            output.append(char)
            index += 1
            continue
        escaped = value[index + 1]
        if escaped == "u" and index + 6 <= len(value):
            output.append(chr(int(value[index + 2:index + 6], 16)))
            index += 6
            continue
        output.append({"n": "\n", "t": "\t", "r": "\r"}.get(escaped, escaped))
        index += 2
    return "".join(output)


def solidity_constants(source: str) -> dict[str, str]:
    return {
        match.group(1): unescape_solidity(match.group(2))
        for match in SOLIDITY_CONSTANT.finditer(source)
    }


class SolidarityTest(unittest.TestCase):
    def setUp(self) -> None:
        self.source = (
            Path(__file__).resolve().parents[1]
            / "examples"
            / "solidarity.fusion"
        ).read_text(encoding="utf-8")

    def test_interpreter_prints_every_section(self) -> None:
        output = io.StringIO()
        run_source(self.source, output=output)
        text = output.getvalue()

        self.assertIn("version = 1", text)
        self.assertIn("⁰ = 0", text)
        self.assertIn("₀ = 0", text)
        self.assertIn("¹ = 000000", text)
        self.assertIn("triangle = square = circle", text)
        self.assertIn("byte = 01", text)
        self.assertIn("two point five = 2.5", text)
        self.assertIn("pi = 3.141592653589793", text)
        self.assertIn("one hundred point five percent = 1.005", text)
        self.assertIn("three point three five = 3.35", text)
        self.assertIn("financial institute of augmented trade", text)
        self.assertIn("currency by trade of the mind", text)
        self.assertIn("solidarity = life = love = trade = fiat", text)

    def test_bytecode_matches_the_interpreter(self) -> None:
        expected = io.StringIO()
        run_source(self.source, output=expected)

        bytecode = compile_source(self.source)
        self.assertEqual(verify_bytecode(bytecode), [])

        output = io.StringIO()
        run_bytecode(bytecode, output=output)
        self.assertEqual(output.getvalue(), expected.getvalue())

    def test_generated_files_match_the_data_file(self) -> None:
        data = generator.load()

        self.assertEqual(
            generator.SOLIDITY.read_text(encoding="utf-8"),
            generator.build_solidity(data),
            "contracts/Solidarity.sol drifted from fusion/data/solidarity.json; "
            "run python fusion/tools/generate_solidarity.py",
        )
        self.assertEqual(
            generator.FUSION.read_text(encoding="utf-8"),
            generator.build_fusion(data),
            "fusion/examples/solidarity.fusion drifted from "
            "fusion/data/solidarity.json; run python fusion/tools/generate_solidarity.py",
        )

    def test_glossary_data_has_no_duplicate_units_or_lexicon_groups(self) -> None:
        data = generator.load()

        symbols = [item["symbol"] for item in data["numbers"]]
        self.assertEqual(
            len(symbols),
            len(set(symbols)),
            "duplicate number symbols in fusion/data/solidarity.json",
        )

        unit_names = [unit["name"] for unit in data["units"]]
        self.assertEqual(
            len(unit_names),
            len(set(unit_names)),
            f"duplicate unit names: "
            f"{sorted({n for n in unit_names if unit_names.count(n) > 1})}",
        )

        decimal_names = [item["name"] for item in data["decimals"]]
        self.assertEqual(
            len(decimal_names),
            len(set(decimal_names)),
            f"duplicate decimal names: "
            f"{sorted({n for n in decimal_names if decimal_names.count(n) > 1})}",
        )

        groups = [tuple(group) for group in data["lexicon"]]
        self.assertEqual(
            len(groups),
            len(set(groups)),
            "repeated lexicon group in fusion/data/solidarity.json",
        )

        terms = [term for group in data["lexicon"] for term in group]
        self.assertEqual(
            len(terms),
            len(set(terms)),
            "repeated lexicon term across groups in fusion/data/solidarity.json",
        )

    def test_generator_rejects_bad_number_entries(self) -> None:
        data = generator.load()
        data["numbers"][0]["symbol"] = "a"
        with self.assertRaises(ValueError) as context:
            generator.validate(data)
        self.assertIn("unknown number symbol", str(context.exception))

        data = generator.load()
        data["numbers"][1]["symbol"] = data["numbers"][0]["symbol"]
        with self.assertRaises(ValueError) as context:
            generator.validate(data)
        self.assertIn("duplicate number symbol", str(context.exception))

        data = generator.load()
        data["numbers"][0]["value"] = "12x"
        with self.assertRaises(ValueError) as context:
            generator.validate(data)
        self.assertIn("digit string", str(context.exception))

        data = generator.load()
        data["numbers"][0] = {"symbol": "⁰"}
        with self.assertRaises(ValueError) as context:
            generator.validate(data)
        self.assertIn("exactly 'symbol' and 'value'", str(context.exception))

    def test_generator_rejects_bad_decimal_values_and_names(self) -> None:
        for value in ("", "abc", "1e5", "NaN", "Infinity", "2.5.1"):
            data = generator.load()
            data["decimals"][0]["value"] = value
            with self.assertRaises(ValueError) as context:
                generator.validate(data)
            self.assertIn("decimal value", str(context.exception))

        for name in ("", "  pi", "pi ", "pi = 3", "two\nlines"):
            data = generator.load()
            data["decimals"][0]["name"] = name
            with self.assertRaises(ValueError) as context:
                generator.validate(data)
            self.assertIn("name", str(context.exception))

    def test_generator_rejects_duplicate_decimal_names(self) -> None:
        data = generator.load()
        data["decimals"].append(dict(data["decimals"][0]))
        with self.assertRaises(ValueError) as context:
            generator.validate(data)
        self.assertIn("duplicate decimal names", str(context.exception))

    def test_contract_text_matches_the_bytecode_output(self) -> None:
        data = generator.load()
        constants = solidity_constants(generator.SOLIDITY.read_text(encoding="utf-8"))
        self.assertEqual(set(constants), {"VERSION", "NUMBERS", "SHAPES", "DECIMALS", "LEXICON"})

        output = io.StringIO()
        run_bytecode(compile_source(self.source), output=output)
        lines = output.getvalue().splitlines()
        self.assertEqual(len(lines), 6, output.getvalue())

        self.assertEqual(lines[0], f"version = {data['version']}")
        self.assertEqual(constants["VERSION"], str(data["version"]))
        self.assertEqual(lines[1], constants["NUMBERS"])
        self.assertEqual(lines[2], constants["SHAPES"])
        self.assertEqual(lines[3], constants["DECIMALS"])
        self.assertEqual(lines[4], constants["LEXICON"])
        self.assertEqual(
            " ".join(lines[1:5]),
            constants["NUMBERS"] + " " + constants["SHAPES"] + " " + constants["DECIMALS"] + " " + constants["LEXICON"],
            "the contract glossary text and the bytecode output must match exactly",
        )
        self.assertEqual(lines[5], f"solidarity = {data['core']}")

if __name__ == "__main__":
    unittest.main()
