const deployerKey = process.env.DEPLOYER_PRIVATE_KEY;
const tatumKey = process.env.TATUM_API_KEY;

export default {
  solidity: "0.8.24",
  networks: {
    "wireless-upgrade": {
      type: "http",
      chainId: 42161,
      url: "https://arbitrum-one-mainnet.gateway.tatum.io",
      httpHeaders: tatumKey ? { "x-api-key": tatumKey } : {},
      accounts: deployerKey ? [deployerKey] : [],
    },
  },
};
