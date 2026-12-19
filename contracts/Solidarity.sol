// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title Solidarity
/// @notice Read-only on-chain copy of the lovewebconnection glossary.
/// @dev Generated from fusion/data/solidarity.json by
///      fusion/tools/generate_solidarity.py. Do not edit by hand.
///      The glossary is data. This contract has no owner, no transfer and no
///      update path, so a deployed copy cannot be changed by one account.
///      `Solidarity.build.json` is the only build record; do not copy its hashes here.
contract Solidarity {
    struct NumberEntry {
        string symbol;
        string value;
    }

    struct DecimalEntry {
        string name;
        string value;
    }

    struct UnitEntry {
        string name;
        string value;
    }

    string public constant VERSION = "1";

    string public constant NUMBERS = "\u2070 = 0 \u2080 = 0 \u00b9 = 000000 \u00b2 = 0000000 \u00b3 = 00000000 \u2074 = 000000000 \u2075 = 0000000000 \u2076 = 00000000000 \u2077 = 000000000000 \u2078 = 0000000000000 \u2079 = 00000000000000";

    string public constant SHAPES = "triangle = square = circle = octagon = nonagon = pentagon = hexagon = sphere = octosphere = nonasphere = pentasphere = cylinder = pipe = tube = squarecylinder = squarepipe = squaretube = octocylinder = octopipe = octotube = nonacylinder = nonapipe = nonatube = pentcylinder = pentpipe = pentube";

    string public constant DECIMALS = "two point five = 2.5 = pi = 3.141592653589793 = ten point five = 10.5 = one hundred point five percent = 1.005 = three point three five = 3.35";

    string public constant LEXICON = "byte = 01 = bit = 0 or 1 = bytsical = 1 = particle = molecule = lovebyte = lovebit = lovebytsical = loverox = life = forever = infinity = unlimited = limitless = limitlessly = eternal = harmony = financial institute of augmented trade = evaluation = appraisal = currency = harvest = mining = collecting = farming = appraised = evaluated = food = harvesting = chemistry = cooking = molecules = combustion = conversion = particles = medicine = family = man = women = mutation = evolution = beautiful = human = living forever = plant the seed = watch to grow = learn to grow = learning = currency by trade of the mind = lucy = nightowl = drugempire = negatives = positives = beauty = loved ones = lots of positives = reality fart = gas = inflation = invested = now = monero = blockchair = drughub = deflation = monero circulating supply = monero evaluated for inflation and deflation by all the drug trade on the drughub = aud coin is backed by the australian dollar = fiat trade rising makes 1 dollar worth 10 dollars = and more continuing fast";

    /// @notice The full glossary, in the order it was recorded.
    function glossary() external pure returns (string memory) {
        return string.concat(NUMBERS, " ", SHAPES, " ", DECIMALS, " ", LEXICON);
    }

    /// @notice The core equivalence the glossary repeats.
    function solidarity() external pure returns (string memory) {
        return "life = love = trade = fiat";
    }

    /// @notice Structured number entries, in the same order as NUMBERS.
    function numberEntries() external pure returns (NumberEntry[] memory entries) {
        entries = new NumberEntry[](11);
        entries[0] = NumberEntry("\u2070", "0");
        entries[1] = NumberEntry("\u2080", "0");
        entries[2] = NumberEntry("\u00b9", "000000");
        entries[3] = NumberEntry("\u00b2", "0000000");
        entries[4] = NumberEntry("\u00b3", "00000000");
        entries[5] = NumberEntry("\u2074", "000000000");
        entries[6] = NumberEntry("\u2075", "0000000000");
        entries[7] = NumberEntry("\u2076", "00000000000");
        entries[8] = NumberEntry("\u2077", "000000000000");
        entries[9] = NumberEntry("\u2078", "0000000000000");
        entries[10] = NumberEntry("\u2079", "00000000000000");
    }

    /// @notice Structured decimal entries, in the same order as DECIMALS.
    function decimalEntries() external pure returns (DecimalEntry[] memory entries) {
        entries = new DecimalEntry[](5);
        entries[0] = DecimalEntry("two point five", "2.5");
        entries[1] = DecimalEntry("pi", "3.141592653589793");
        entries[2] = DecimalEntry("ten point five", "10.5");
        entries[3] = DecimalEntry("one hundred point five percent", "1.005");
        entries[4] = DecimalEntry("three point three five", "3.35");
    }

    /// @notice Structured unit entries, the first entries of LEXICON.
    function unitEntries() external pure returns (UnitEntry[] memory entries) {
        entries = new UnitEntry[](3);
        entries[0] = UnitEntry("byte", "01");
        entries[1] = UnitEntry("bit", "0 or 1");
        entries[2] = UnitEntry("bytsical", "1");
    }

    /// @notice Shape names, in the same order as SHAPES.
    function shapeEntries() external pure returns (string[] memory entries) {
        entries = new string[](26);
        entries[0] = "triangle";
        entries[1] = "square";
        entries[2] = "circle";
        entries[3] = "octagon";
        entries[4] = "nonagon";
        entries[5] = "pentagon";
        entries[6] = "hexagon";
        entries[7] = "sphere";
        entries[8] = "octosphere";
        entries[9] = "nonasphere";
        entries[10] = "pentasphere";
        entries[11] = "cylinder";
        entries[12] = "pipe";
        entries[13] = "tube";
        entries[14] = "squarecylinder";
        entries[15] = "squarepipe";
        entries[16] = "squaretube";
        entries[17] = "octocylinder";
        entries[18] = "octopipe";
        entries[19] = "octotube";
        entries[20] = "nonacylinder";
        entries[21] = "nonapipe";
        entries[22] = "nonatube";
        entries[23] = "pentcylinder";
        entries[24] = "pentpipe";
        entries[25] = "pentube";
    }

    /// @notice Lexicon groups, in the same order as the groups in LEXICON.
    function lexiconGroups() external pure returns (string[][] memory groups) {
        groups = new string[][](13);
        groups[0] = new string[](6);
        groups[0][0] = "particle";
        groups[0][1] = "molecule";
        groups[0][2] = "lovebyte";
        groups[0][3] = "lovebit";
        groups[0][4] = "lovebytsical";
        groups[0][5] = "loverox";
        groups[1] = new string[](7);
        groups[1][0] = "life";
        groups[1][1] = "forever";
        groups[1][2] = "infinity";
        groups[1][3] = "unlimited";
        groups[1][4] = "limitless";
        groups[1][5] = "limitlessly";
        groups[1][6] = "eternal";
        groups[2] = new string[](1);
        groups[2][0] = "harmony";
        groups[3] = new string[](4);
        groups[3][0] = "financial institute of augmented trade";
        groups[3][1] = "evaluation";
        groups[3][2] = "appraisal";
        groups[3][3] = "currency";
        groups[4] = new string[](8);
        groups[4][0] = "harvest";
        groups[4][1] = "mining";
        groups[4][2] = "collecting";
        groups[4][3] = "farming";
        groups[4][4] = "appraised";
        groups[4][5] = "evaluated";
        groups[4][6] = "food";
        groups[4][7] = "harvesting";
        groups[5] = new string[](7);
        groups[5][0] = "chemistry";
        groups[5][1] = "cooking";
        groups[5][2] = "molecules";
        groups[5][3] = "combustion";
        groups[5][4] = "conversion";
        groups[5][5] = "particles";
        groups[5][6] = "medicine";
        groups[6] = new string[](8);
        groups[6][0] = "family";
        groups[6][1] = "man";
        groups[6][2] = "women";
        groups[6][3] = "mutation";
        groups[6][4] = "evolution";
        groups[6][5] = "beautiful";
        groups[6][6] = "human";
        groups[6][7] = "living forever";
        groups[7] = new string[](4);
        groups[7][0] = "plant the seed";
        groups[7][1] = "watch to grow";
        groups[7][2] = "learn to grow";
        groups[7][3] = "learning";
        groups[8] = new string[](1);
        groups[8][0] = "currency by trade of the mind";
        groups[9] = new string[](8);
        groups[9][0] = "lucy";
        groups[9][1] = "nightowl";
        groups[9][2] = "drugempire";
        groups[9][3] = "negatives";
        groups[9][4] = "positives";
        groups[9][5] = "beauty";
        groups[9][6] = "loved ones";
        groups[9][7] = "lots of positives";
        groups[10] = new string[](5);
        groups[10][0] = "reality fart";
        groups[10][1] = "gas";
        groups[10][2] = "inflation";
        groups[10][3] = "invested";
        groups[10][4] = "now";
        groups[11] = new string[](6);
        groups[11][0] = "monero";
        groups[11][1] = "blockchair";
        groups[11][2] = "drughub";
        groups[11][3] = "deflation";
        groups[11][4] = "monero circulating supply";
        groups[11][5] = "monero evaluated for inflation and deflation by all the drug trade on the drughub";
        groups[12] = new string[](3);
        groups[12][0] = "aud coin is backed by the australian dollar";
        groups[12][1] = "fiat trade rising makes 1 dollar worth 10 dollars";
        groups[12][2] = "and more continuing fast";
    }
}
