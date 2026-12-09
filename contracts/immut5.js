const solc = require('solc');
const fs = require('fs');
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

console.log('MetaKakoon keys:', Object.keys(compiled).join(', '));
console.log('immutableReferences:', JSON.stringify(compiled.immutableReferences));
