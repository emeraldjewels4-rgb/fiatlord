// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title MoneroEvaluation
/// @notice Stores Blockchair Monero circulating-supply readings for Drughub
///         evaluation and measures supply inflation or deflation over time.
/// @dev Readings are piconero values copied from the Blockchair field
///      chain.circulation_xmr (1 XMR = 10^12 piconero). The contract compares
///      two supply inputs and returns the signed change in piconero, the signed
///      change in basis points truncated toward zero, and a direction. It moves
///      no funds. `MoneroEvaluation.build.json` is the only build record; do not
///      copy its hashes here.
contract MoneroEvaluation {
    enum Direction {
        Unchanged,
        Inflation,
        Deflation
    }

    struct Reading {
        uint64 height;
        uint64 timestamp;
        uint128 circulationPiconero;
    }

    address public immutable recorder;
    Reading[] private _readings;

    event ReadingRecorded(
        uint256 indexed index,
        address indexed recorder,
        uint64 height,
        uint64 timestamp,
        uint128 circulationPiconero
    );

    error NotRecorder();
    error ZeroSupply();
    error TimeNotIncreasing();
    error HeightDecreasing();
    error IndexOutOfRange();
    error InvalidRange();
    error NotEnoughReadings();

    modifier onlyRecorder() {
        if (msg.sender != recorder) revert NotRecorder();
        _;
    }

    constructor() {
        recorder = msg.sender;
    }

    /// @notice Append one Monero supply reading. Only the deployer can record.
    /// @param height Monero block height the reading came from.
    /// @param timestamp Unix time in seconds for the reading.
    /// @param circulationPiconero Circulating supply in piconero, must be > 0.
    function recordReading(
        uint64 height,
        uint64 timestamp,
        uint128 circulationPiconero
    ) external onlyRecorder {
        if (circulationPiconero == 0) revert ZeroSupply();
        uint256 length = _readings.length;
        if (length > 0) {
            Reading storage last = _readings[length - 1];
            if (timestamp <= last.timestamp) revert TimeNotIncreasing();
            if (height < last.height) revert HeightDecreasing();
        }
        _readings.push(
            Reading({
                height: height,
                timestamp: timestamp,
                circulationPiconero: circulationPiconero
            })
        );
        emit ReadingRecorded(length, msg.sender, height, timestamp, circulationPiconero);
    }

    /// @notice Number of stored supply readings.
    function readingCount() external view returns (uint256) {
        return _readings.length;
    }

    /// @notice Stored reading at an index.
    function readingAt(uint256 index) external view returns (Reading memory) {
        if (index >= _readings.length) revert IndexOutOfRange();
        return _readings[index];
    }

    /// @notice The newest stored supply reading.
    function latestReading() external view returns (Reading memory) {
        uint256 length = _readings.length;
        if (length == 0) revert IndexOutOfRange();
        return _readings[length - 1];
    }

    /// @notice Evaluate Monero inflation or deflation from two supply values.
    /// @param previousPiconero Earlier circulating supply in piconero (> 0).
    /// @param currentPiconero Later circulating supply in piconero.
    /// @return changePiconero current - previous, signed piconero.
    /// @return changeBps Signed basis points, truncated toward zero.
    /// @return direction Unchanged, Inflation when supply rose, or Deflation when it fell.
    function evaluateSupply(
        uint128 previousPiconero,
        uint128 currentPiconero
    ) public pure returns (int256 changePiconero, int256 changeBps, Direction direction) {
        if (previousPiconero == 0) revert ZeroSupply();
        int256 previous = int256(uint256(previousPiconero));
        int256 current = int256(uint256(currentPiconero));
        changePiconero = current - previous;
        changeBps = (changePiconero * 10_000) / previous;
        if (changePiconero > 0) {
            direction = Direction.Inflation;
        } else if (changePiconero < 0) {
            direction = Direction.Deflation;
        } else {
            direction = Direction.Unchanged;
        }
    }

    /// @notice Evaluate two stored readings. currentIndex must be later than previousIndex.
    function evaluateReadings(
        uint256 previousIndex,
        uint256 currentIndex
    ) external view returns (int256 changePiconero, int256 changeBps, Direction direction) {
        if (previousIndex >= _readings.length || currentIndex >= _readings.length) {
            revert IndexOutOfRange();
        }
        if (currentIndex <= previousIndex) revert InvalidRange();
        return evaluateSupply(
            _readings[previousIndex].circulationPiconero,
            _readings[currentIndex].circulationPiconero
        );
    }

    /// @notice Evaluate the newest reading against the reading before it.
    function evaluateLatest()
        external
        view
        returns (int256 changePiconero, int256 changeBps, Direction direction)
    {
        uint256 length = _readings.length;
        if (length < 2) revert NotEnoughReadings();
        return evaluateSupply(
            _readings[length - 2].circulationPiconero,
            _readings[length - 1].circulationPiconero
        );
    }
}
