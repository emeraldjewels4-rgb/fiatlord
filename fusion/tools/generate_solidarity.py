"""Generate the Solidarity glossary files from fusion/data/solidarity.json.

fusion/data/solidarity.json is the only source. This script writes:

    contracts/Solidarity.sol
    fusion/examples/solidarity.fusion

Run it after any change to the data file, then rebuild the recorded contract
hashes with `npm run build:solidarity` in contracts/.
"""

from __future__ import annotations

import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
DATA = ROOT / "fusion" / "data" / "solidarity.json"
SOLIDITY = ROOT / "contracts" / "Solidarity.sol"
FUSION = ROOT / "fusion" / "examples" / "solidarity.fusion"

NUMBER_SYMBOLS = "⁰₀¹²³⁴⁵⁶⁷⁸⁹"


def load(path: Path = DATA) -> dict:
    with path.open(encoding="utf-8") as handle:
        data = json.load(handle)
    validate(data)
    return data


def validate(data: dict) -> None:
    """Reject duplicate unit names and repeated lexicon groups in the source."""
    numbers = data["numbers"]
    if len(numbers) > len(NUMBER_SYMBOLS):
        raise ValueError(
            f"solidarity.json has {len(numbers)} numbers, "
            f"more than the {len(NUMBER_SYMBOLS)} symbols available"
        )

    decimal_names = [item["name"] for item in data.get("decimals", [])]
    if len(decimal_names) != len(set(decimal_names)):
        duplicates = sorted({name for name in decimal_names if decimal_names.count(name) > 1})
        raise ValueError(f"duplicate decimal names in solidarity.json: {duplicates}")

    names = [unit["name"] for unit in data["units"]]
    if len(names) != len(set(names)):
        duplicates = sorted({name for name in names if names.count(name) > 1})
        raise ValueError(f"duplicate unit names in solidarity.json: {duplicates}")

    groups = [tuple(group) for group in data["lexicon"]]
    if len(groups) != len(set(groups)):
        raise ValueError("repeated lexicon group in solidarity.json")

    terms = [term for group in data["lexicon"] for term in group]
    if len(terms) != len(set(terms)):
        duplicates = sorted({term for term in terms if terms.count(term) > 1})
        raise ValueError(f"repeated lexicon term across groups: {duplicates}")


def numbers_line(data: dict) -> str:
    return " ".join(
        f"{NUMBER_SYMBOLS[scale - 1]} = {digits}"
        for scale, digits in enumerate(data["numbers"], start=1)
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
