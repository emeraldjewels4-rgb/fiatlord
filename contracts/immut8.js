const fs = require('fs');
const crypto = require('crypto');
const { keccak256 } = require('ethers');
const solc = require('solc');
const SRC = fs.readFileSync('./MetaKakoon.sol','utf8');

const compiled = JSON.parse(solc.compile(JSON.stringify({
  language:'Solidity',
  sources:{ 'MetaKakoon.sol':{ content:SRC } },
  settings:{
    optimizer:{ enabled:false, runs:200 },
    viaIR:false,
    outputSelection:{ 'MetaKakoon.sol':{ 'MetaKakoon':['*'] } }
  }
}))).MetaKakoon;

const runtime = compiled.evm.deployedBytecode.object;
const creation = compiled.evm.bytecode.object;

// Immutable groups from solc (Shanghai): keys are slot-type codes, values are the
// 32-byte words inside deployed bytecode that get patched by the constructor.
const immutGroups = compiled.evm.deployedBytecode.immutableReferences || {};
const numWords = Object.values(immutGroups).flat().length;
console.log('immutable word count in deployed bytecode:', numWords);
console.log('immutable groups:', JSON.stringify(immutGroups, null, 2));

// The words inside deployed bytecode (the compiled runtime) are ZERO-padded placeholders.
// A real deployment substitutes the constructor-passed values.
function wordAt(bytecodeHex, bytePos){
  const buf = Buffer.from(bytecodeHex.slice(2),'hex');
  // bytePos is byte index from start of code; 32-byte word starting there
  return buf.slice(bytePos, bytePos + 32).toString('hex');
}

console.log('Zero-placeholder words in compiled runtime (start byte -> hex):');
for (const [type, words] of Object.entries(immutGroups)){
  for (const w of words){
    console.log(`  type ${type} @ byte ${w.start}: ${wordAt(runtime, w.start)}`);
  }
}

// The actual values (feeWallet, treasury, epoch) get PUSH32'd during construction
// and written into those slots via SSTORE in the constructor. Pull them from the
// constructor bytecode: locate each SSTORE (0x4b) and the PUSH32 (0x7f) before it.
const ct = Buffer.from(creation.slice(2),'hex');
const constructorSStores = [];
for (let i = 0; i < ct.length; i++){
  if (ct[i] === 0x4b){
    // PUSH32 at i-33
    if (i >= 33 && ct[i-33] === 0x7f){
      constructorSStores.push({
        bytePos: i,
        value: ct.slice(i-32, i).toString('hex')
      });
    }
  }
}
console.log('\nConstructor SSTOREs with PUSH32 values:');
for (const s of constructorSStores){
  console.log(`  @ byte ${s.bytePos}: ${s.value}`);
}
