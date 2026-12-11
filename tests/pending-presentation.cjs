const fs=require('fs'),vm=require('vm'),assert=require('assert/strict'),ts=require('typescript');
const m={exports:{}};const code=ts.transpileModule(fs.readFileSync('src/lib/pointLogPresentation.ts','utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS}}).outputText;vm.runInNewContext('(function(exports){'+code+'})(exports)',{exports:m.exports});const {pointLogPresentation:p,summarizePointLogs:s}=m.exports;let n=0;function check(name,fn){fn();console.log('PASS '+name);n++}
check('pending label',()=>assert.equal(p({type:'pending',points:0}).label,'付与保留'));
check('resolved label',()=>assert.equal(p({type:'pending',points:0,status:'resolved'}).label,'保留解消'));
check('pending always zero',()=>assert.equal(p({type:'pending',points:999}).points,0));
check('resolved always zero',()=>assert.equal(p({type:'pending',points:999,status:'resolved'}).signedPoints,'0 pt'));
check('purchase unchanged',()=>assert.equal(p({type:'add',points:34}).signedPoints,'+34 pt'));
check('use unchanged',()=>assert.equal(p({type:'use',points:10}).signedPoints,'-10 pt'));
check('admin positive unchanged',()=>assert.equal(p({type:'add',points:7}).label,'付与'));
check('admin negative unchanged',()=>assert.equal(p({type:'use',points:7}).label,'利用'));
const logs=[{type:'pending',points:999},{type:'pending',points:999,status:'resolved'},{type:'add',points:34},{type:'use',points:10}];
check('pending excluded from sums',()=>assert.equal(s(logs).addPointsTotal,34));
check('pending excluded from use counts',()=>{assert.equal(s(logs).useLogsCount,1);assert.equal(s(logs).usePointsTotal,10)});
check('display has no mutation',()=>{const before=JSON.stringify(logs);logs.forEach(p);s(logs);assert.equal(JSON.stringify(logs),before)});
check('page CSV/filter/display integration',()=>{const source=fs.readFileSync('src/app/admin/logs/page.tsx','utf8');assert(source.includes('pointLogPresentation(log).signedPoints'));assert(source.includes("log.type === 'pending' ? pointLogPresentation(log).label : log.type"));assert(source.includes("value: 'pending'"));assert(source.includes('summarizePointLogs(logs)'))});
console.log('TOTAL '+n);
