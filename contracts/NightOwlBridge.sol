// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title Wrapped NIGHTOWL bridge
/// @notice A testnet prototype. It is not audited. Do not use it with real funds.
///
/// @dev NIGHTOWL is the 8-decimal native coin of the Loveriver chain. This
///      contract lives on an EVM chain and holds an 18-decimal wrapped copy.
///      A threshold of bridge validators signs a mint after NIGHTOWL is
///      deposited to the custody address on Loveriver. A holder burns the
///      wrapped coin to request a release on Loveriver.
///
///      The Loveriver EVM path accepts transfers only, not contracts, so the
///      lock side is a custody address plus a memo. The release side is a
///      service that sends the native coin after it verifies the validator
///      signatures. That service is the trust boundary, not this contract.
///      `NightOwlBridge.build.json` is the only build record; do not copy its hashes here.
contract NightOwlBridge {
    string public constant name = "Wrapped NIGHTOWL";
    string public constant symbol = "wNIGHTOWL";
    uint8 public constant decimals = 18;

    /// @dev 1 NIGHTOWL is 10^8 units; the wrapped coin has 18 decimals.
    uint256 public constant UNIT_SCALE = 10 ** 10;
    uint256 private constant LOVERIVER_ADDRESS_VERSION = 0x46;
    uint256 private constant SECP256K1N_HALF =
        0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    address public owner;
    address public pendingOwner;
    bool public paused;
    uint256 public threshold;

    address[] public validators;
    mapping(address => bool) public isValidator;

    /// @dev A mint digest can be used once, even if the signatures are valid.
    mapping(bytes32 => bool) public usedMints;

    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    uint256 public totalSupply;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);
    event Mint(address indexed to, uint256 amount8, uint256 nonce, uint256 deadline, bytes32 digest);
    event Burn(address indexed from, uint256 amount8, string loveriverRecipient);
    event ValidatorSet(address[] validators, uint256 threshold);
    event Paused(bool paused);
    event OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);

    modifier onlyOwner() {
        require(msg.sender == owner, "not owner");
        _;
    }

    modifier whenNotPaused() {
        require(!paused, "paused");
        _;
    }

    constructor(
        address initialOwner,
        address[] memory initialValidators,
        uint256 initialThreshold
    ) {
        require(initialOwner != address(0), "zero owner");
        require(initialValidators.length > 0, "no validators");
        require(
            initialThreshold > 0 && initialThreshold <= initialValidators.length,
            "bad threshold"
        );
        owner = initialOwner;
        _setValidators(initialValidators, initialThreshold);
    }

    /// @notice Mint wrapped NIGHTOWL to `to` after a Loveriver deposit.
    /// @param amount8 The deposited amount in 8-decimal NIGHTOWL units.
    /// @param nonce The Loveriver transaction hash as an integer. It makes the
    ///        digest unique even when two deposits have the same recipient and
    ///        amount.
    /// @param deadline The last block timestamp, in seconds, when this mint is
    ///        valid.
    /// @param signatures Validator signatures over the mint digest, sorted by
    ///        signer address in ascending order.
    function mint(
        address to,
        uint256 amount8,
        uint256 nonce,
        uint256 deadline,
        bytes[] calldata signatures
    ) external whenNotPaused {
        require(to != address(0), "zero recipient");
        require(amount8 > 0, "zero amount");
        require(block.timestamp <= deadline, "mint expired");
        require(signatures.length >= threshold, "not enough signatures");

        bytes32 digest = keccak256(
            abi.encode(block.chainid, address(this), to, amount8, nonce, deadline, "mint")
        );
        _verifySignatures(digest, signatures);
        // Verify before marking, or an invalid call could consume the digest
        // and block the real mint. There is no external call after this point.
        require(!usedMints[digest], "mint already used");
        usedMints[digest] = true;

        _mint(to, amount8 * UNIT_SCALE);
        emit Mint(to, amount8, nonce, deadline, digest);
    }

    /// @notice Burn wrapped NIGHTOWL and ask the validators for a release.
    /// @param amount8 The amount in 8-decimal NIGHTOWL units.
    /// @param loveriverRecipient The `fl...` address that should receive the
    ///        native coin on Loveriver. It must have a valid base58 checksum.
    function burn(uint256 amount8, string calldata loveriverRecipient)
        external
        whenNotPaused
    {
        require(amount8 > 0, "zero amount");
        require(_isLoveriverRecipient(loveriverRecipient), "bad recipient");

        _burn(msg.sender, amount8 * UNIT_SCALE);
        emit Burn(msg.sender, amount8, loveriverRecipient);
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

    function transferFrom(address from, address to, uint256 value)
        external
        returns (bool)
    {
        uint256 allowed = allowance[from][msg.sender];
        require(allowed >= value, "allowance");
        if (allowed != type(uint256).max) {
            allowance[from][msg.sender] = allowed - value;
        }
        _transfer(from, to, value);
        return true;
    }

    /// @notice Start a two-step transfer of contract ownership.
    /// @param nextOwner The address that must call acceptOwnership.
    function transferOwnership(address nextOwner) external onlyOwner {
        require(nextOwner != address(0), "zero owner");
        pendingOwner = nextOwner;
        emit OwnershipTransferStarted(owner, nextOwner);
    }

    /// @notice Accept ownership after the current owner starts a transfer.
    function acceptOwnership() external {
        require(msg.sender == pendingOwner, "not pending owner");
        address previous = owner;
        owner = msg.sender;
        pendingOwner = address(0);
        emit OwnershipTransferred(previous, msg.sender);
    }

    /// @notice Replace the validator set and threshold. Use a multisig owner in
    ///         any deployment that holds value.
    function setValidators(address[] calldata next, uint256 nextThreshold)
        external
        onlyOwner
    {
        _setValidators(next, nextThreshold);
    }

    function setPaused(bool next) external onlyOwner {
        paused = next;
        emit Paused(next);
    }

    function _setValidators(address[] memory next, uint256 nextThreshold)
        internal
    {
        require(next.length > 0, "no validators");
        require(nextThreshold > 0 && nextThreshold <= next.length, "bad threshold");

        for (uint256 i = 0; i < validators.length; i++) {
            isValidator[validators[i]] = false;
        }
        delete validators;

        address previous = address(0);
        for (uint256 i = 0; i < next.length; i++) {
            address validator = next[i];
            require(validator != address(0), "zero validator");
            require(uint160(validator) > uint160(previous), "validators not sorted");
            require(!isValidator[validator], "duplicate validator");
            isValidator[validator] = true;
            validators.push(validator);
            previous = validator;
        }
        threshold = nextThreshold;
        emit ValidatorSet(next, nextThreshold);
    }

    function _verifySignatures(bytes32 digest, bytes[] calldata signatures)
        internal
        view
    {
        bytes32 ethSigned = keccak256(
            abi.encodePacked("\x19Ethereum Signed Message:\n32", digest)
        );
        address previous = address(0);
        uint256 accepted = 0;

        for (uint256 i = 0; i < signatures.length; i++) {
            require(signatures[i].length == 65, "bad signature length");
            bytes calldata signature = signatures[i];
            bytes32 r = bytes32(signature[0:32]);
            bytes32 s = bytes32(signature[32:64]);
            require(uint256(s) <= SECP256K1N_HALF, "high signature s");
            uint8 v = uint8(signature[64]);
            if (v < 27) {
                v += 27;
            }
            require(v == 27 || v == 28, "bad signature v");

            address signer = ecrecover(ethSigned, v, r, s);
            require(signer != address(0), "bad signature");
            require(uint160(signer) > uint160(previous), "signatures not sorted");
            require(isValidator[signer], "not a validator");
            previous = signer;
            accepted += 1;
        }

        require(accepted >= threshold, "not enough signatures");
    }

    function _isLoveriverRecipient(string calldata recipient) private pure returns (bool) {
        bytes calldata data = bytes(recipient);
        if (data.length != 36) return false;
        if (uint8(data[0]) != 0x66 || uint8(data[1]) != 0x6c) return false;

        uint256 value = 0;
        for (uint256 i = 2; i < data.length; i++) {
            uint256 digit = _base58Digit(uint8(data[i]));
            if (digit >= 58) return false;
            value = value * 58 + digit;
        }

        // The decoded payload is 25 bytes: version 0x46, 20-byte address body
        // and a 4-byte SHA-256 checksum of the first 21 bytes.
        if ((value >> 192) != LOVERIVER_ADDRESS_VERSION) return false;

        bytes memory payload = new bytes(21);
        uint256 shifted = value >> 32;
        for (uint256 i = 21; i > 0; i--) {
            payload[i - 1] = bytes1(uint8(shifted));
            shifted >>= 8;
        }
        return
            uint32(uint256(sha256(payload)) >> 224) ==
            uint32(value);
    }

    function _base58Digit(uint8 character) private pure returns (uint256) {
        if (character >= 0x31 && character <= 0x39) {
            return uint256(character) - 0x31;
        }
        if (character >= 0x41 && character <= 0x48) {
            return uint256(character) - 0x41 + 9;
        }
        if (character >= 0x4a && character <= 0x4e) {
            return uint256(character) - 0x4a + 17;
        }
        if (character >= 0x50 && character <= 0x5a) {
            return uint256(character) - 0x50 + 22;
        }
        if (character >= 0x61 && character <= 0x6b) {
            return uint256(character) - 0x61 + 33;
        }
        if (character >= 0x6d && character <= 0x7a) {
            return uint256(character) - 0x6d + 44;
        }
        return 58;
    }

    function _transfer(address from, address to, uint256 value) internal {
        require(to != address(0), "zero recipient");
        uint256 fromBalance = balanceOf[from];
        require(fromBalance >= value, "balance");
        unchecked {
            balanceOf[from] = fromBalance - value;
        }
        balanceOf[to] += value;
        emit Transfer(from, to, value);
    }

    function _mint(address to, uint256 value) internal {
        totalSupply += value;
        balanceOf[to] += value;
        emit Transfer(address(0), to, value);
    }

    function _burn(address from, uint256 value) internal {
        uint256 fromBalance = balanceOf[from];
        require(fromBalance >= value, "balance");
        unchecked {
            balanceOf[from] = fromBalance - value;
            totalSupply -= value;
        }
        emit Transfer(from, address(0), value);
    }
}
