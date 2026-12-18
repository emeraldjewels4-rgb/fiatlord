"""Generate the Solidarity glossary files from fusion/data/solidarity.json.

fusion/data/solidarity.json is the only source. This script writes:

    contracts/Solidarity.sol
    fusion/examples/solidarity.fusion

Run it after any change to the data file, then rebuild the recorded contract
hashes with `npm run build:solidarity` in contracts/.
"""

from __future__ import annotations

from decimal import Decimal, InvalidOperation
import json
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[2]
DATA = ROOT / "fusion" / "data" / "solidarity.json"
SOLIDITY = ROOT / "contracts" / "Solidarity.sol"
FUSION = ROOT / "fusion" / "examples" / "solidarity.fusion"

NUMBER_SYMBOLS = "⁰₀¹²³⁴⁵⁶⁷⁸⁹"
DIGITS = re.compile(r"[0-9]+")
DECIMAL = re.compile(r"[+-]?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)")


def load(path: Path = DATA) -> dict:
    with path.open(encoding="utf-8") as handle:
        data = json.load(handle)
    validate(data)
    return data


def _check_name(kind: str, value: object) -> str:
    if not isinstance(value, str) or not value:
        raise ValueError(f"{kind} name must be a non-empty string")
    if value != value.strip():
        raise ValueError(f"{kind} name has leading or trailing whitespace: {value!r}")
    if "\n" in value or "\r" in value:
        raise ValueError(f"{kind} name must be one line: {value!r}")
    if " = " in value:
        raise ValueError(f"{kind} name must not contain ' = ': {value!r}")
    return value


def validate(data: dict) -> None:
    """Check the glossary source before writing generated files."""
    numbers = data.get("numbers")
    if not isinstance(numbers, list):
        raise ValueError("solidarity.json numbers must be a list")
    symbols: list[str] = []
    for entry in numbers:
        if not isinstance(entry, dict) or set(entry) != {"symbol", "value"}:
            raise ValueError(
                "each numbers entry must have exactly 'symbol' and 'value'"
            )
        symbol = entry["symbol"]
        value = entry["value"]
        if not isinstance(symbol, str) or symbol not in NUMBER_SYMBOLS:
            raise ValueError(f"unknown number symbol: {symbol!r}")
        if not isinstance(value, str) or not DIGITS.fullmatch(value):
            raise ValueError(
                f"number value for {symbol!r} must be a non-empty digit string"
            )
        if symbol in symbols:
            raise ValueError(f"duplicate number symbol: {symbol!r}")
        symbols.append(symbol)

    decimal_names: list[str] = []
    for entry in data.get("decimals", []):
        if not isinstance(entry, dict) or set(entry) != {"name", "value"}:
            raise ValueError(
                "each decimals entry must have exactly 'name' and 'value'"
            )
        decimal_names.append(_check_name("decimal", entry["name"]))
        value = entry["value"]
        if not isinstance(value, str) or not DECIMAL.fullmatch(value):
            raise ValueError(
                f"decimal value for {entry['name']!r} must be a decimal string"
            )
        try:
            parsed = Decimal(value)
        except InvalidOperation:
            raise ValueError(
                f"decimal value for {entry['name']!r} is not a number"
            ) from None
        if not parsed.is_finite():
            raise ValueError(
                f"decimal value for {entry['name']!r} must be finite"
            )
    if len(decimal_names) != len(set(decimal_names)):
        duplicates = sorted({name for name in decimal_names if decimal_names.count(name) > 1})
        raise ValueError(f"duplicate decimal names in solidarity.json: {duplicates}")

    names = [_check_name("unit", unit["name"]) for unit in data["units"]]
    if len(names) != len(set(names)):
        duplicates = sorted({name for name in names if names.count(name) > 1})
        raise ValueError(f"duplicate unit names in solidarity.json: {duplicates}")

    groups = [tuple(group) for group in data["lexicon"]]
    if len(groups) != len(set(groups)):
        raise ValueError("repeated lexicon group in solidarity.json")

    terms: list[str] = []
    for group in data["lexicon"]:
        for term in group:
            terms.append(_check_name("lexicon term", term))
    if len(terms) != len(set(terms)):
        duplicates = sorted({term for term in terms if terms.count(term) > 1})
        raise ValueError(f"repeated lexicon term across groups: {duplicates}")


def numbers_line(data: dict) -> str:
    return " ".join(
        f"{item['symbol']} = {item['value']}"
        for item in data["numbers"]
    )


def shapes_line(data: dict) -> str:
    return " = ".join(data["shapes"])


def decimals_line(data: dict) -> str:
    return " = ".join(
        f"{item['name']} = {item['value']}"
        for item in data.get("decimals", [])
    )


def lexicon_terms(data: dict) -> list[str]:
    terms = [name for unit in data["units"] for name in (unit["name"], unit["value"])]
    for group in data["lexicon"]:
        terms.extend(group)
    return terms


def lexicon_line(data: dict) -> str:
    return " = ".join(lexicon_terms(data))


def sol_string(value: str) -> str:
    escaped = []
    for char in value:
        if char in ('"', "\\"):
            escaped.append("\\" + char)
        elif ord(char) > 0x7E:
            escaped.append(f"\\u{ord(char):04x}")
        else:
            escaped.append(char)
    return "".join(escaped)


def fusion_string(value: str) -> str:
    return value.replace("\\", "\\\\").replace('"', '\\"')


def _pair_entries(data: dict, field: str, kind: str, key: str) -> str:
    items = data.get(field, [])
    lines = [f"        entries = new {kind}[]({len(items)});"]
    for index, item in enumerate(items):
        lines.append(
            f'        entries[{index}] = {kind}("{sol_string(item[key])}", "{sol_string(item["value"])}");'
        )
    return "\n".join(lines)


def _string_entries(items: list[str]) -> str:
    lines = [f"        entries = new string[]({len(items)});"]
    for index, item in enumerate(items):
        lines.append(f'        entries[{index}] = "{sol_string(item)}";')
    return "\n".join(lines)


def _lexicon_groups(groups: list[list[str]]) -> str:
    lines = [f"        groups = new string[][]({len(groups)});"]
    for group_index, group in enumerate(groups):
        lines.append(f"        groups[{group_index}] = new string[]({len(group)});")
        for term_index, term in enumerate(group):
            lines.append(
                f'        groups[{group_index}][{term_index}] = "{sol_string(term)}";'
            )
    return "\n".join(lines)


def build_solidity(data: dict) -> str:
    return f"""// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title Solidarity
/// @notice Read-only on-chain copy of the lovewebconnection glossary.
/// @dev Generated from fusion/data/solidarity.json by
///      fusion/tools/generate_solidarity.py. Do not edit by hand.
///      The glossary is data. This contract has no owner, no transfer and no
///      update path, so a deployed copy cannot be changed by one account.
contract Solidarity {{
    struct NumberEntry {{
        string symbol;
        string value;
    }}

    struct DecimalEntry {{
        string name;
        string value;
    }}

    struct UnitEntry {{
        string name;
        string value;
    }}

    string public constant VERSION = "{data["version"]}";

    string public constant NUMBERS = "{sol_string(numbers_line(data))}";

    string public constant SHAPES = "{sol_string(shapes_line(data))}";

    string public constant DECIMALS = "{sol_string(decimals_line(data))}";

    string public constant LEXICON = "{sol_string(lexicon_line(data))}";

    /// @notice The full glossary, in the order it was recorded.
    function glossary() external pure returns (string memory) {{
        return string.concat(NUMBERS, " ", SHAPES, " ", DECIMALS, " ", LEXICON);
    }}

    /// @notice The core equivalence the glossary repeats.
    function solidarity() external pure returns (string memory) {{
        return "{sol_string(data["core"])}";
    }}

    /// @notice Structured number entries, in the same order as NUMBERS.
    function numberEntries() external pure returns (NumberEntry[] memory entries) {{
{_pair_entries(data, "numbers", "NumberEntry", "symbol")}
    }}

    /// @notice Structured decimal entries, in the same order as DECIMALS.
    function decimalEntries() external pure returns (DecimalEntry[] memory entries) {{
{_pair_entries(data, "decimals", "DecimalEntry", "name")}
    }}

    /// @notice Structured unit entries, the first entries of LEXICON.
    function unitEntries() external pure returns (UnitEntry[] memory entries) {{
{_pair_entries(data, "units", "UnitEntry", "name")}
    }}

    /// @notice Shape names, in the same order as SHAPES.
    function shapeEntries() external pure returns (string[] memory entries) {{
{_string_entries(data["shapes"])}
    }}

    /// @notice Lexicon groups, in the same order as the groups in LEXICON.
    function lexiconGroups() external pure returns (string[][] memory groups) {{
{_lexicon_groups(data["lexicon"])}
    }}
}}
"""


def build_fusion(data: dict) -> str:
    return f"""// Solidarity glossary, written so the whole list compiles to FUS2 bytecode.
// Generated from fusion/data/solidarity.json by
// fusion/tools/generate_solidarity.py. Do not edit by hand.
// It prints data only. It does not move funds or change any chain state.

def label(name, value) {{ return name + " = " + value }}

let numbers = "{fusion_string(numbers_line(data))}"
let shapes = "{fusion_string(shapes_line(data))}"
let decimals = "{fusion_string(decimals_line(data))}"
let lexicon = "{fusion_string(lexicon_line(data))}"

print(label("version", "{data["version"]}"))
print(numbers)
print(shapes)
print(decimals)
print(lexicon)
print(label("solidarity", "{fusion_string(data["core"])}"))
"""


def main() -> None:
    data = load()
    SOLIDITY.write_text(build_solidity(data), encoding="utf-8", newline="\n")
    FUSION.write_text(build_fusion(data), encoding="utf-8", newline="\n")
    print(f"wrote {SOLIDITY.relative_to(ROOT)}")
    print(f"wrote {FUSION.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
