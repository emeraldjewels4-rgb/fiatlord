// Runtime test for contracts/Solidarity.sol.
//
// Run from this directory, after `npm ci`:
//   cd contracts && npm test
//
// build-solidarity.cjs only proves the source compiles and that its bytecode has
// not changed. This test deploys the contract to a local ganache chain and calls
// glossary(), so the constant concatenation is checked at run time against the
// text in fusion/data/solidarity.json, the single source for the glossary.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ganache = require('ganache');
const { ethers } = require('ethers');
const solc = require('solc');

const DATA = path.resolve(__dirname, '../../fusion/data/solidarity.json');
const SOURCE = path.resolve(__dirname, '../Solidarity.sol');

// Same symbol order the generator uses: ⁰, ₀, then ¹..⁹ for data.numbers.
const NUMBER_SYMBOLS = '⁰₀¹²³⁴⁵⁶⁷⁸⁹';

function compile() {
  const source = fs.readFileSync(SOURCE, 'utf8');
  const input = {
    language: 'Solidity',
    sources: { 'Solidarity.sol': { content: source } },
    settings: {
      optimizer: { enabled: false, runs: 200 },
      outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object'] } }
    }
  };
  const out = JSON.parse(solc.compile(JSON.stringify(input)));
  const errors = (out.errors || []).filter((e) => e.severity === 'error');
  if (errors.length) throw new Error(errors.map((e) => e.formattedMessage).join('\n'));
  const c = out.contracts['Solidarity.sol'].Solidarity;
  assert.ok(c.evm.bytecode.object, 'compiler returned no creation bytecode');
  return { abi: c.abi, bytecode: '0x' + c.evm.bytecode.object };
}

// The exact text the deployed contract must return, built from the data file.
function expectedText() {
  const data = JSON.parse(fs.readFileSync(DATA, 'utf8'));
  const numbers = data.numbers
    .map((digits, i) => `${NUMBER_SYMBOLS[i]} = ${digits}`)
    .join(' ');
  const shapes = data.shapes.join(' = ');
  const decimals = (data.decimals || [])
    .flatMap((item) => [item.name, item.value])
    .join(' = ');
  const lexicon = [
    ...data.units.flatMap((unit) => [unit.name, unit.value]),
    ...data.lexicon.flat()
  ].join(' = ');
  return {
    data,
    numbers,
    shapes,
    decimals,
    lexicon,
    glossary: `${numbers} ${shapes} ${decimals} ${lexicon}`
  };
}

async function main() {
  const provider = ganache.provider({
    logging: { quiet: true },
    wallet: { deterministic: true }
  });
  const rpc = new ethers.BrowserProvider(provider);

  try {
    const signer = await rpc.getSigner(0);
    const { abi, bytecode } = compile();
    const contract = await new ethers.ContractFactory(abi, bytecode, signer).deploy();
    await contract.waitForDeployment();

    const address = await contract.getAddress();
    assert.ok((await provider.request({ method: 'eth_getCode', params: [address, 'latest'] })) !== '0x',
      'the contract must have runtime code at its address');

    const expected = expectedText();
    const glossary = await contract.glossary();
    assert.equal(glossary, expected.glossary, 'glossary() must return the full text from the data file');

    // The parts must match the data file one by one, so a broken join names the
    // section that changed instead of only the whole string.
    assert.equal(await contract.NUMBERS(), expected.numbers, 'NUMBERS must match the data file');
    assert.equal(await contract.SHAPES(), expected.shapes, 'SHAPES must match the data file');
    assert.equal(await contract.DECIMALS(), expected.decimals, 'DECIMALS must match the data file');
    assert.equal(await contract.LEXICON(), expected.lexicon, 'LEXICON must match the data file');
    assert.equal(glossary, [expected.numbers, expected.shapes, expected.decimals, expected.lexicon].join(' '),
      'glossary() must join the four constants with one space');
    assert.equal(await contract.solidarity(), expected.data.core, 'solidarity() must return the core line');
    assert.equal(await contract.VERSION(), String(expected.data.version), 'VERSION must match the data file');

    // Guard against a test that passes on an empty or shortened deployment.
    assert.ok(glossary.length > 500, 'glossary() must not be truncated');
    assert.ok(glossary.includes('currency by trade of the mind'), 'glossary() must include the last term');

    console.log(`ok 1 - deployed Solidarity returns glossary() of ${glossary.length} characters`);
    console.log('ok 2 - NUMBERS, SHAPES, DECIMALS, LEXICON, VERSION and solidarity() match the data file');
    console.log('\n2 passed');
  } finally {
    rpc.destroy();
    await provider.disconnect();
  }
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  }
);
