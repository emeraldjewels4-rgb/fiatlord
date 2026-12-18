// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title RealityMine
/// @notice Small demo: a mining counter and a 1000-year inflation example.
/// @dev No money, no transfers and no time travel. Inflation is a pure linear
///      example at 1% per year for 1000 years, which multiplies an amount by 11.
contract RealityMine {
    uint256 public constant INFLATION_BPS_PER_YEAR = 100; // 1.00% per year
    uint256 public constant INFLATION_YEARS = 1000;
    uint256 public constant BPS = 10_000;
    // 1 + 1% * 1000 years = 11.
    uint256 public constant INFLATION_FACTOR = 1 + (INFLATION_BPS_PER_YEAR * INFLATION_YEARS) / BPS;

    mapping(address => uint256) public mined;
    uint256 public totalMined;

    event Mined(address indexed miner, uint256 amount, uint256 total);

    /// @notice Add 1 to the caller's mined count and to the total.
    function mine() external {
        mined[msg.sender] += 1;
        totalMined += 1;
        emit Mined(msg.sender, 1, totalMined);
    }

    /// @notice Return amount after 1000 years of simple 1% yearly inflation.
    /// @dev Linear, not compounded: amount * 11. It reverts when amount is above
    ///      floor((2^256 - 1) / 11), because the result does not fit in uint256.
    function inflatedAfter1000Years(uint256 amount) external pure returns (uint256) {
        return amount * INFLATION_FACTOR;
    }
}
