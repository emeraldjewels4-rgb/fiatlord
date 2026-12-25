// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title AssetToken
/// @notice Fixed-supply ERC-20 token for a planned mainnet asset deployment.
///
/// @dev One contract handles any decimal count up to 18. The constructor mints
///      the whole supply to `owner` and records `feeWallet` as a public address
///      for fee routing. There is no mint, burn, pause, blacklist or owner-only
///      function. The build record is `AssetToken.build.json`. Rebuild it with
///      `npm run build:asset-token`.
contract AssetToken {
    string public name;
    string public symbol;
    uint8 public decimals;
    uint256 public totalSupply;
    address public owner;
    address public feeWallet;

    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed tokenOwner, address indexed spender, uint256 value);

    error ZeroAddress();
    error EmptyText();
    error EmptySupply();
    error InvalidDecimals(uint8 decimals);
    error InsufficientBalance(address from, uint256 balance, uint256 needed);
    error InsufficientAllowance(
        address tokenOwner,
        address spender,
        uint256 allowance,
        uint256 needed
    );

    constructor(
        string memory name_,
        string memory symbol_,
        uint8 decimals_,
        uint256 initialSupply_,
        address owner_,
        address feeWallet_
    ) {
        if (bytes(name_).length == 0 || bytes(symbol_).length == 0) revert EmptyText();
        if (decimals_ > 18) revert InvalidDecimals(decimals_);
        if (initialSupply_ == 0) revert EmptySupply();
        if (owner_ == address(0) || feeWallet_ == address(0)) revert ZeroAddress();

        name = name_;
        symbol = symbol_;
        decimals = decimals_;
        owner = owner_;
        feeWallet = feeWallet_;

        uint256 supply = initialSupply_ * (10 ** uint256(decimals_));
        totalSupply = supply;
        balanceOf[owner_] = supply;
        emit Transfer(address(0), owner_, supply);
    }

    function transfer(address to, uint256 value) external returns (bool) {
        _transfer(msg.sender, to, value);
        return true;
    }

    function approve(address spender, uint256 value) external returns (bool) {
        if (spender == address(0)) revert ZeroAddress();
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

    function _transfer(address from, address to, uint256 value) internal {
        if (from == address(0) || to == address(0)) revert ZeroAddress();
        uint256 balance = balanceOf[from];
        if (balance < value) revert InsufficientBalance(from, balance, value);
        unchecked {
            balanceOf[from] = balance - value;
            balanceOf[to] += value;
        }
        emit Transfer(from, to, value);
    }
}
