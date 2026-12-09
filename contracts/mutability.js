const solc = require('solc');
const fs = require('fs');
const SRC = fs.readFileSync('./MetaKakoon.sol','utf8');
const compiled = JSON.parse(solc.compile(JSON.stringify({
  language:'Solidity',
  sources:{ 'MetaKakoon.sol':{ content:SRC } },
  settings:{
    optimizer:{ enabled:false, runs:200 },
    viaIR:false,
    outputSelection:{ '*':{ '*':['evm.bytecode.object','evm.deployedBytecode.object','metadata','storageLayout'] } }
  }
}))).contracts['MetaKakoon.sol'].MetaKakoon;

const creation = compiled.evm.bytecode.object;
const runtime = compiled.evm.deployedBytecode.object;

// runtime SSTORE positions and the PUSH32 immutables pushed before them.
const rt = Buffer.from(runtime.slice(2),'hex');
const sstores = [];
for (let i = 0; i < rt.length; i++) if (rt[i] === 0x4b) sstores.push(i);
console.log('runtime SSTORE count:', sstores.length);
for (const p of sstores){
  const v = (p >= 32) ? '0x' + rt.slice(p-32,p).toString('hex') : null;
  console.log('  SSTORE @ byte', p, v ? 'imm value=' + v : 'near start');
}

// Find SSTORE/PUSH32 inside the constructor portion of the creation bytecode.
// Creation bytecode = constructor + runtime; the suffixes stop at the end of constructor.
// The end-of-constructor marker is usually 0x0061ffff... but easier: search the
// whole creation for immutables written via PUSH32 .. SSTORE.
const ct = Buffer.from(creation.slice(2),'hex');
const c_sstores = [];
for (let i = 0; i < ct.length; i++) if (ct[i] === 0x4b) c_sstores.push(i);
console.log('creation SSTORE count:', c_sstores.length);
for (const p of c_sstores){
  const v = (p >= 32) ? '0x' + ct.slice(p-32,p).toString('hex') : null;
  console.log('  constructor SSTORE @ byte', p, v ? 'imm value=' + v : 'near start');
}

// Decide where the runtime code begins inside the creation bytecode.
// After compilation with optimizer off and unlinked creation code, the constructor
// ends with a CODECOPY that copies the remaining bytes as runtime. Search for the
// pattern: PUSH <len> PUSH <offset> CODECOPY ... and then CODESIZE-based lengths.
// Simpler: the constructor ends and runtime begins right after the last constructor
// SSTORE, at least when sampler doesn't add post-constructor code. Compare lengths:
// runtimeBytes = 11225; creationBytes = 15776; so constructor should be 4551 bytes.
console.log('runtime bytes:', runtime.length/2, 'creation bytes:', creation.length/2, 'constructor bytes:', (creation.length/2 - runtime.length/2));

// Check that runtime portion of creation matches standalone deployed bytecode.
const runtimeInCreation = creation.slice(-runtime.length);
console.log('runtime tail of creation == standalone deployedBytecode:', runtimeInCreation === runtime);
