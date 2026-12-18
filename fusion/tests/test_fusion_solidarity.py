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
SOLIDITY_STRING = r'"((?:[^"\\]|\\.)*)"'
SOLIDITY_PAIR = re.compile(
    r'entries\[\d+\] = \w+\(' + SOLIDITY_STRING + r', ' + SOLIDITY_STRING + r'\);'
)
SOLIDITY_SHAPE = re.compile(r'entries\[\d+\] = ' + SOLIDITY_STRING + r';')
SOLIDITY_GROUP = re.compile(
    r'groups\[(\d+)\]\[(\d+)\] = ' + SOLIDITY_STRING + r';'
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


def solidity_body(source: str, name: str) -> str:
    start = source.index(f"function {name}(")
    opening = source.index("{", start)
    depth = 0
    for index in range(opening, len(source)):
        if source[index] == "{":
            depth += 1
        elif source[index] == "}":
            depth -= 1
            if depth == 0:
                return source[opening + 1:index]
    raise AssertionError(f"unterminated function {name}")


def solidity_pairs(source: str, name: str) -> list[list[str]]:
    body = solidity_body(source, name)
    return [
        [unescape_solidity(match.group(1)), unescape_solidity(match.group(2))]
        for match in SOLIDITY_PAIR.finditer(body)
    ]


def solidity_strings(source: str, name: str) -> list[str]:
    body = solidity_body(source, name)
    return [unescape_solidity(match.group(1)) for match in SOLIDITY_SHAPE.finditer(body)]


def solidity_groups(source: str, name: str) -> list[list[str]]:
    body = solidity_body(source, name)
    groups: dict[int, dict[int, str]] = {}
    for match in SOLIDITY_GROUP.finditer(body):
        group = int(match.group(1))
        term = int(match.group(2))
        groups.setdefault(group, {})[term] = unescape_solidity(match.group(3))
    return [
        [groups[group][term] for term in sorted(groups[group])]
        for group in sorted(groups)
    ]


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

    def test_generator_uses_the_lexer_glyph_table(self) -> None:
        from fusion import lexer

        self.assertEqual(generator.SUPERSCRIPT_SEQUENCE, lexer.SUPERSCRIPT_ORDER[1:])
        self.assertEqual(generator.NUMBER_SYMBOLS, "⁰₀" + lexer.SUPERSCRIPT_ORDER[1:])
        self.assertTrue(set(generator.NUMBER_SYMBOLS) <= set(lexer.UNICODE_DIGITS))

    def test_number_values_follow_the_full_sequence(self) -> None:
        data = generator.load()
        expected = generator.expected_numbers()
        self.assertEqual(
            [(item["symbol"], item["value"]) for item in data["numbers"]],
            list(expected.items()),
        )

        for symbol, bad_value in (("⁸", "0" * 12), ("⁹", "0" * 13)):
            data = generator.load()
            entry = next(item for item in data["numbers"] if item["symbol"] == symbol)
            entry["value"] = bad_value
            with self.subTest(symbol=symbol), self.assertRaises(ValueError) as context:
                generator.validate(data)
            self.assertIn("number value", str(context.exception))

        for symbol in ("₀", "⁸", "⁹"):
            data = generator.load()
            data["numbers"] = [
                item for item in data["numbers"] if item["symbol"] != symbol
            ]
            with self.subTest(symbol=symbol), self.assertRaises(ValueError) as context:
                generator.validate(data)
            self.assertIn("missing number symbol", str(context.exception))

        data = generator.load()
        data["numbers"][2], data["numbers"][3] = data["numbers"][3], data["numbers"][2]
        with self.assertRaises(ValueError) as context:
            generator.validate(data)
        self.assertIn("order", str(context.exception))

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

    def test_generator_rejects_bad_section_types(self) -> None:
        for field in ("numbers", "units", "decimals", "shapes", "lexicon"):
            for mode in ("string", "missing"):
                data = generator.load()
                if mode == "string":
                    data[field] = "not a list"
                else:
                    del data[field]
                with self.subTest(field=field, mode=mode), self.assertRaises(ValueError) as context:
                    generator.validate(data)
                self.assertIn(f"{field} must be a list", str(context.exception))

        for field, bad_value in (
            ("version", True),
            ("version", "1"),
            ("version", -1),
            ("core", 7),
            ("core", " core"),
            ("core", "two\nlines"),
        ):
            data = generator.load()
            data[field] = bad_value
            with self.subTest(field=field, bad_value=bad_value), self.assertRaises(ValueError):
                generator.validate(data)

    def test_generator_rejects_bad_shapes_and_units(self) -> None:
        for shape in ("", " shape", "shape ", "a = b", "two\nlines", 7):
            data = generator.load()
            data["shapes"][0] = shape
            with self.subTest(shape=shape), self.assertRaises(ValueError) as context:
                generator.validate(data)
            self.assertIn("shape name", str(context.exception))

        data = generator.load()
        data["shapes"].append(data["shapes"][0])
        with self.assertRaises(ValueError) as context:
            generator.validate(data)
        self.assertIn("duplicate shape names", str(context.exception))

        for bad_unit in (
            ["not", "an object"],
            {"name": "x"},
            {"name": "x", "value": "1", "extra": True},
            {"name": "", "value": "1"},
            {"name": "x", "value": ""},
            {"name": "x", "value": 1},
            {"name": "x", "value": " padded"},
            {"name": "x", "value": "a = b"},
            {"name": "x", "value": "two\nlines"},
        ):
            data = generator.load()
            data["units"].append(bad_unit)
            with self.subTest(bad_unit=bad_unit), self.assertRaises(ValueError):
                generator.validate(data)

        data = generator.load()
        data["units"].append(dict(data["units"][0]))
        with self.assertRaises(ValueError) as context:
            generator.validate(data)
        self.assertIn("duplicate unit names", str(context.exception))

    def test_generator_rejects_bad_lexicon_groups(self) -> None:
        data = generator.load()
        data["lexicon"][0] = []
        with self.assertRaises(ValueError) as context:
            generator.validate(data)
        self.assertIn("must not be empty", str(context.exception))

        for group in ("not a list", {"term": "particle"}, None):
            data = generator.load()
            data["lexicon"][0] = group
            with self.subTest(group=group), self.assertRaises(ValueError) as context:
                generator.validate(data)
            self.assertIn("must be a list", str(context.exception))

        for term in ("", " term", "term ", "a = b", "two\nlines", 3):
            data = generator.load()
            data["lexicon"][0][0] = term
            with self.subTest(term=term), self.assertRaises(ValueError) as context:
                generator.validate(data)
            self.assertIn("lexicon term name", str(context.exception))

    def test_generated_glossary_round_trips_structured_entries(self) -> None:
        data = generator.load()
        data["decimals"][0]["name"] = 'say "hi" \\ café'
        data["lexicon"][0].append('quote "and" \\ slash')
        source = generator.build_solidity(data)

        self.assertEqual(
            solidity_pairs(source, "numberEntries"),
            [[item["symbol"], item["value"]] for item in data["numbers"]],
        )
        self.assertEqual(
            solidity_pairs(source, "decimalEntries"),
            [[item["name"], item["value"]] for item in data["decimals"]],
        )
        self.assertEqual(
            solidity_pairs(source, "unitEntries"),
            [[item["name"], item["value"]] for item in data["units"]],
        )
        self.assertEqual(solidity_strings(source, "shapeEntries"), data["shapes"])
        self.assertEqual(solidity_groups(source, "lexiconGroups"), data["lexicon"])

        output = io.StringIO()
        run_source(generator.build_fusion(data), output=output)
        lines = output.getvalue().splitlines()
        self.assertEqual(lines[1], generator.numbers_line(data))
        self.assertEqual(lines[2], generator.shapes_line(data))
        self.assertEqual(lines[3], generator.decimals_line(data))
        self.assertEqual(lines[4], generator.lexicon_line(data))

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
