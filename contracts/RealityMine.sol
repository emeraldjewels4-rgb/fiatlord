// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title RealityMine
/// @notice Small demo: a mining counter and a 1-day inflation example.
/// @dev No money, no transfers and no time travel. Inflation is a pure linear
///      example at 5% per day for 1 day, rounded down to whole units.
///      `RealityMine.build.json` is the only build record; do not copy its hashes here.
contract RealityMine {
    uint256 public constant INFLATION_BPS_PER_DAY = 500; // 5.00% per day
    uint256 public constant INFLATION_DAYS = 1;
    uint256 public constant BPS = 10_000;
    // 1 + 5% * 1 day = 1.05, kept as a fraction so the factor stays exact.
    uint256 public constant INFLATION_NUMERATOR = BPS + INFLATION_BPS_PER_DAY * INFLATION_DAYS;

    mapping(address => uint256) public mined;
    uint256 public totalMined;

    event Mined(address indexed miner, uint256 amount, uint256 total);

    /// @notice Add 1 to the caller's mined count and to the total.
    function mine() external {
        mined[msg.sender] += 1;
        totalMined += 1;
        emit Mined(msg.sender, 1, totalMined);
    }

    /// @notice Return amount after 1 day of simple 5% daily inflation.
    /// @dev Linear, not compounded: amount + 5% of amount, rounded down.
    ///      It reverts when amount is above floor((2^256 - 1) / 10,500),
    ///      because amount * INFLATION_NUMERATOR does not fit in uint256.
    function inflatedAfterOneDay(uint256 amount) external pure returns (uint256) {
        return (amount * INFLATION_NUMERATOR) / BPS;
    }
}
