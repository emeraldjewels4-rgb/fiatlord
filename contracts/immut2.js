const solc = require('solc');
const fs = require('fs');
const SRC = fs.readFileSync('./MetaKakoon.sol','utf8');
const compiled = JSON.parse(solc.compile(JSON.stringify({
  language:'Solidity',
  sources:{ 'MetaKakoon.sol':{ content:SRC } },
  settings:{
    optimizer:{ enabled:false, runs:200 },
    viaIR:false,
    outputSelection:{ '*':{ '*':['evm.bytecode.object','evm.deployedBytecode.object','metadata','immutableReferences'] } }
  }
}))).contracts['MetaKakoon.sol'].MetaKakoon;

console.log('immutableReferences (creation output):', JSON.stringify(compiled.immutableReferences, null, 2));
