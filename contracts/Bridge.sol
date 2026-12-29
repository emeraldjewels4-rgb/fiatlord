// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/access/Ownable.sol";

contract Bridge is Ownable {
    using SafeERC20 for IERC20;

    IERC20 public immutable token;
    uint256 public nonce;

    event Locked(address indexed user, uint256 amount, uint256 nonce);
    event Unlocked(address indexed to, uint256 amount, uint256 nonce);

    constructor(address _token) Ownable(msg.sender) {
        token = IERC20(_token);
    }

    function lock(uint256 amount) external {
        require(amount > 0, "amount must be > 0");
        token.safeTransferFrom(msg.sender, address(this), amount);
        emit Locked(msg.sender, amount, nonce);
        nonce++;
    }

    function unlock(address to, uint256 amount, uint256 n) external onlyOwner {
        require(amount > 0, "amount must be > 0");
        token.safeTransfer(to, amount);
        emit Unlocked(to, amount, n);
    }
}
