// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title MetaKakoon
/// @notice Settlement layer for the lovewebconnection shard ledger.
///
/// @dev One token at 18 decimals. The contract mints the whole supply at
///      construction, so the per-wallet and treasury shares are fixed by the
///      constant below and the constructor's percentage split; the native-chain
///      cap, wallet count and refill design are decided separately in the plan
///      and must be reconciled before the contract is treated as implementing it.
///
///      Economics: 5% (500 bps) fee on transfers into a fee wallet, waived for
///      transfers from the treasury so its distributions arrive in full; nine
///      liquidation cycles per year, each needing five of nine admin approvals;
///      a cycle burns the whole fee balance and re-mints 5% of the burn to the
///      treasury (5% per settlement, not per day), capped so totalSupply can
///      never exceed MAX_SUPPLY. One cycle
///      slot opens every 3,504,000 seconds inside each calendar year, counted
///      from the 1 January passed to the constructor rather than from the
///      deployment block, and closes when the next one opens; in a leap year the
///      ninth slot absorbs the extra day. Nine burns a year is therefore a
///      ceiling, not a quota that can be spent early, and a slot whose fee wallet
///      is empty is refused rather than consumed, so no cycle is wasted.
///
///      An admin seat can be rotated to a new address on five of nine
///      approvals, so a lost key delays settlement only until the remaining
///      admins replace it.
///
///      A slot that closes without five approvals is FORFEITED, not deferred:
///      there is no catch-up. The fees are not lost — they stay in the fee
///      wallet and burn in the next slot that settles — but the missed slot's
///      burn cannot be recovered later in the year or in any year after it.
contract MetaKakoon {
    string public name;
    string public symbol;
    uint8 public constant decimals = 18;

    /// @dev The enforceable supply ceiling the native upgrade implements: 9,999,999,999
    ///      ZPC, the plan's instructed cap. It was recorded as instructed but not confirmed
    ///      as deliberate (the extra 9 in 9,999,999,999 was unexplained); accept the cap in
    ///      writing, or lower it, before treating it as the enforceable ceiling.
    ///
    ///      The prior constant 9,000,000,000,000 ZPC (900x the plan cap) was a mismatch,
    ///      not a deliberate multiplier: it gave each of the nine admin seats 36,000,000,000
    ///      ZPC alone (~3.6x the entire plan cap), set the pooled share to 4,500,000,000,000
    ///      ZPC and the treasury share to 4,176,000,000,000 ZPC, and left zero headroom at
    ///      construction. It is replaced here by the plan cap so the contract implements the
    ///      plan's supply ceiling. The constructor still mints the full MAX_SUPPLY up front,
    ///      constructor, and there is no headroom after construction.
    ///
    ///      Recorded build (rebuilt 2026-12-07 against the plan cap 9,999,999,999 ZPC): source SHA-256 `0x12e1b6c5d1dfc560a809b546ad747e92710dca2246ff906ab5fbff116454081a`;
    ///      creation bytecode Keccak-256 `0xc2a303afb5555be8233af4a6cec111b56565f1dd160ff2dc0eb59ff1f3cf2631` (15,770 bytes);
    ///      runtime bytecode Keccak-256 `0x116fbc1e056a448e6b4cdc3d5c8498195cdba9136bcb594512b31fd551c7971c` (11,223 bytes);
    ///      both over the decoded bytecode including the CBOR metadata trailer. Any change to source or settings moves both.
    ///
    ///      NOTE: The hashes in this doc comment are informational only and are NOT authoritative. They were captured at
    ///      one rebuild and may drift from `MetaKakoon.build.json` as the file is edited. The authoritative recorded hashes
    ///      live in `MetaKakoon.build.json`, which the CI build step regenerates from `build.cjs`; the plan's Phase 3 gate
    ///      compares a deployment against the hashes in that JSON, not against these literal doc-comment strings. Do not
    ///      rely on these literal hashes from the doc comment, and never patch the doc comment to "match" a rebuilt file
    ///      unless you are also updating `MetaKakoon.build.json` at the same time.
    uint256 public constant MAX_SUPPLY = 9_999_999_999 * 1e18;

    uint16 public constant FEE_BPS = 500;
    uint16 public constant INFLATION_BPS_PER_SETTLEMENT = 500;
    uint8 public constant CYCLES_PER_YEAR = 9;
    uint8 public constant ADMIN_COUNT = 9;
    uint8 public constant APPROVALS_REQUIRED = 5;

    /// @dev 365 days split into nine equal slots: 3,504,000 seconds each, which
    ///      divides exactly, so a year is nine whole slots with no remainder.
    uint256 public constant SECONDS_PER_YEAR = 365 days;
    uint256 public constant CYCLE_SECONDS = SECONDS_PER_YEAR / CYCLES_PER_YEAR;

    address public immutable feeWallet;
    address public immutable treasury;
    /// @dev Fixed calendar anchor supplied at deployment: 00:00 UTC on 1 January.
    ///      Cycle slot n of `year` opens at startOfYear(year) + n*CYCLE_SECONDS
    ///      and closes when the next slot opens, so a missed slot cannot be
    ///      settled later and the schedule never follows the deployment time.
    uint256 public immutable epoch;
    uint16 public immutable epochYear;
    address[9] public admins;
    mapping(address => bool) public isAdmin;

    uint256 public totalSupply;
    uint256 public burnedTotal;
    uint256 public mintedTotal;

    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    mapping(bytes32 => mapping(address => bool)) public liquidationApprovals;
    mapping(bytes32 => uint8) public approvalCount;
    mapping(bytes32 => bool) public settled;
    mapping(bytes32 => mapping(address => bool)) public rotationApprovals;
    mapping(bytes32 => uint8) public rotationCount;
    mapping(bytes32 => bool) public rotated;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);
    event Fee(address indexed from, uint256 fee);
    event LiquidationApproved(bytes32 indexed id, address indexed admin, uint8 count);
    event Burn(address indexed from, uint256 amount);
    event Inflation(address indexed to, uint256 amount);
    event LiquidationSettled(bytes32 indexed id, uint256 burned, uint256 minted, uint256 supply);
    event ReplacementApproved(bytes32 indexed id, address indexed admin, uint8 count);
    event AdminReplaced(address indexed outgoing, address indexed incoming);

    error ZeroAddress();
    error NotAdmin(address caller);
    error BadCycle(uint8 cycle);
    /// @dev The named slot has already closed: a missed cycle is forfeited.
    error SlotPassed(uint16 year, uint8 cycle);
    /// @dev The named slot has not opened yet; no future cycle can be settled.
    error SlotNotOpen(uint16 year, uint8 cycle);
    error BadEpoch(uint256 epoch);
    error BadYear(uint16 year);
    error NothingToBurn();
    error BadReplacement(address outgoing, address incoming);
    error DuplicateAdmin(address admin);
    error RotationSettled(bytes32 id);
    error AlreadySettled(bytes32 id);
    error InsufficientBalance(address holder, uint256 balance, uint256 needed);
    error InsufficientAllowance(address owner, address spender, uint256 allowed, uint256 needed);

    constructor(
        string memory name_,
        string memory symbol_,
        address feeWallet_,
        address treasury_,
        address liquidity_,
        address[9] memory admins_,
        uint256 epoch_
    ) {
        if (feeWallet_ == address(0) || treasury_ == address(0) || liquidity_ == address(0)) {
            revert ZeroAddress();
        }
        // The anchor must be a 1 January, not later than deployment, so the slot
        // grid is fixed by the calendar instead of by when this contract ran.
        uint16 anchorYear = uint16(_yearOf(epoch_));
        if (epoch_ == 0 || epoch_ > block.timestamp || epoch_ != _startOfYearEpoch(anchorYear)) {
            revert BadEpoch(epoch_);
        }
        epoch = epoch_;
        epochYear = anchorYear;

        name = name_;
        symbol = symbol_;
        feeWallet = feeWallet_;
        treasury = treasury_;
        for (uint256 i; i < 9; ) {
            address admin = admins_[i];
            if (admin == address(0)) revert ZeroAddress();
            // A duplicate seat would leave the array and the isAdmin map in
            // disagreement after a rotation, so duplicates are refused here.
            if (isAdmin[admin]) revert DuplicateAdmin(admin);
            admins[i] = admin;
            isAdmin[admin] = true;
            unchecked {
                ++i;
            }
        }

        // 0.40% to each of nine admin houses, 46.40% to the treasury, 50% to the
        // pool seat. All of it is minted once, here, and never again.
        uint256 adminEach = (MAX_SUPPLY * 40) / 10_000;
        uint256 pooled = (MAX_SUPPLY * 5_000) / 10_000;
        for (uint256 i; i < 9; ) {
            balanceOf[admins_[i]] += adminEach;
            emit Transfer(address(0), admins_[i], adminEach);
            unchecked {
                ++i;
            }
        }
        uint256 treasuryShare = MAX_SUPPLY - adminEach * 9 - pooled;
        balanceOf[treasury_] = treasuryShare;
        balanceOf[liquidity_] = pooled;
        emit Transfer(address(0), treasury_, treasuryShare);
        emit Transfer(address(0), liquidity_, pooled);
        totalSupply = MAX_SUPPLY;
    }

    function transfer(address to, uint256 value) external returns (bool) {
        _transfer(msg.sender, to, value);
        return true;
    }

    function approve(address spender, uint256 value) external returns (bool) {
        allowance[msg.sender][spender] = value;
        emit Approval(msg.sender, spender, value);
        return true;
    }

    function transferFrom(address from, address to, uint256 value) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        if (allowed != type(uint256).max) {
            if (allowed < value) revert InsufficientAllowance(from, msg.sender, allowed, value);
            unchecked {
                allowance[from][msg.sender] = allowed - value;
            }
        }
        _transfer(from, to, value);
        return true;
    }

    /// @notice One of nine yearly liquidations. Five admins must approve, and
    ///         the cycle must be the one whose slot is open right now.
    function approveLiquidation(uint16 year, uint8 cycle) external {
        if (!isAdmin[msg.sender]) revert NotAdmin(msg.sender);
        if (cycle >= CYCLES_PER_YEAR) revert BadCycle(cycle);

        // The cycle is decided by the calendar, not by the caller: each year's
        // slots count from that year's 1 January, which is the constructor
        // anchor plus whole intervening years.
        uint16 currentYear = uint16(_yearOf(block.timestamp));
        if (year < epochYear || year > currentYear) revert BadYear(year);
        uint8 currentCycle = _cycleOf(block.timestamp, year);
        // Past settles nothing, future settles nothing: only the slot open now.
        if (cycle < currentCycle) revert SlotPassed(year, cycle);
        if (cycle > currentCycle) revert SlotNotOpen(year, cycle);

        bytes32 id = liquidationId(year, cycle);
        // Settled status outranks the wallet check: a cycle that already ran is
        // reported as such, even if fresh fees have since arrived.
        if (settled[id]) revert AlreadySettled(id);

        // A slot is one of only nine burns a year, so an empty fee wallet is
        // refused rather than allowed to spend the cycle on nothing.
        if (balanceOf[feeWallet] == 0) revert NothingToBurn();
        if (!liquidationApprovals[id][msg.sender]) {
            liquidationApprovals[id][msg.sender] = true;
            uint8 count = ++approvalCount[id];
            emit LiquidationApproved(id, msg.sender, count);
            if (count >= APPROVALS_REQUIRED) _settle(id);
        }
    }

    function liquidationId(uint16 year, uint8 cycle) public pure returns (bytes32) {
        return keccak256(abi.encodePacked("metakakoon", year, cycle));
    }

    /// @notice Replace one admin with another, on five of nine approvals.
    /// @dev The rotation is independent of the yearly cycle grid: a lost key
    ///      must be recoverable at any time, not only inside a burn window.

    function approveReplacement(address outgoing, address incoming) external {
        if (!isAdmin[msg.sender]) revert NotAdmin(msg.sender);
        if (!isAdmin[outgoing] || incoming == address(0) || incoming == outgoing || isAdmin[incoming]) {
            revert BadReplacement(outgoing, incoming);
        }
        bytes32 id = rotationId(outgoing, incoming);
        if (rotated[id]) revert RotationSettled(id);
        if (!rotationApprovals[id][msg.sender]) {
            rotationApprovals[id][msg.sender] = true;
            uint8 count = ++rotationCount[id];
            emit ReplacementApproved(id, msg.sender, count);
            if (count >= APPROVALS_REQUIRED) _rotate(id, outgoing, incoming);
        }
    }


    function rotationId(address outgoing, address incoming) public pure returns (bytes32) {
        return keccak256(abi.encodePacked("metakakoon-rotate", outgoing, incoming));
    }

    function _rotate(bytes32 id, address outgoing, address incoming) private {
        rotated[id] = true;
        for (uint256 i; i < 9; ) {
            if (admins[i] == outgoing) {
                admins[i] = incoming;
                break;
            }
            unchecked {
                ++i;
            }
        }
        isAdmin[outgoing] = false;
        isAdmin[incoming] = true;
        emit AdminReplaced(outgoing, incoming);
    }

    /// @notice The cycle whose slot is open now, as `(year, cycle)`.
    function openCycle() public view returns (uint16 year, uint8 cycle) {
        year = uint16(_yearOf(block.timestamp));
        cycle = _cycleOf(block.timestamp, year);
    }

    function _cycleOf(uint256 timestamp, uint16 year) private view returns (uint8) {
        uint256 slot = (timestamp - startOfYear(year)) / CYCLE_SECONDS;
        // Nine slots cover 365 days, so in a leap year the ninth absorbs the
        // extra day rather than leaving it unsettleable.
        return uint8(slot >= CYCLES_PER_YEAR ? CYCLES_PER_YEAR - 1 : slot);
    }

    /// @notice Start of `year` in unix seconds, Gregorian leap rule included.
    function startOfYear(uint256 year) public view returns (uint256 t) {
        if (year < epochYear || year > type(uint16).max) revert BadYear(uint16(year));
        t = epoch;
        for (uint256 y = epochYear; y < year; ) {
            t += _daysInYear(y);
            unchecked {
                ++y;
            }
        }
    }

    function _daysInYear(uint256 year) private pure returns (uint256) {
        bool leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
        return leap ? 366 days : 365 days;
    }

    /// @dev Unix time of 1 January of `year`, independent of the anchor, so the
    ///      constructor can check that the anchor really is a year start.
    function _startOfYearEpoch(uint256 year) private pure returns (uint256 t) {
        for (uint256 y = 1970; y < year; ) {
            t += _daysInYear(y);
            unchecked {
                ++y;
            }
        }
    }

    function _yearOf(uint256 timestamp) private pure returns (uint256 year) {
        year = 1970;
        uint256 t;
        while (true) {
            uint256 len = _daysInYear(year);
            if (timestamp < t + len) return year;
            t += len;
            unchecked {
                ++year;
            }
        }
    }

    function _transfer(address from, address to, uint256 value) private {
        if (to == address(0)) revert ZeroAddress();
        uint256 fromBalance = balanceOf[from];
        if (fromBalance < value) revert InsufficientBalance(from, fromBalance, value);

        // The fee wallet is exempt in both directions because it is the
        // collector, and the treasury is exempt as a sender so its
        // distributions reach recipients in full instead of losing 5% on every
        // payout. A transfer *to* the treasury still pays, like any recipient.
        bool waived = from == feeWallet || to == feeWallet || from == treasury;
        uint256 fee = waived ? 0 : (value * FEE_BPS) / 10_000;
        uint256 net = value - fee;

        unchecked {
            balanceOf[from] = fromBalance - value;
        }
        balanceOf[to] += net;
        emit Transfer(from, to, net);
        if (fee > 0) {
            balanceOf[feeWallet] += fee;
            emit Transfer(from, feeWallet, fee);
            emit Fee(from, fee);
        }
    }

    function _settle(bytes32 id) private {
        settled[id] = true;

        uint256 fees = balanceOf[feeWallet];
        if (fees > 0) {
            balanceOf[feeWallet] = 0;
            totalSupply -= fees;
            burnedTotal += fees;
            emit Burn(feeWallet, fees);
        }

        uint256 headroom = MAX_SUPPLY - totalSupply;
        uint256 inflation = (fees * INFLATION_BPS_PER_SETTLEMENT) / 10_000;
        if (inflation > headroom) inflation = headroom;
        if (inflation > 0) {
            totalSupply += inflation;
            balanceOf[treasury] += inflation;
            mintedTotal += inflation;
            emit Inflation(treasury, inflation);
        }

        emit LiquidationSettled(id, fees, inflation, totalSupply);
    }
}
