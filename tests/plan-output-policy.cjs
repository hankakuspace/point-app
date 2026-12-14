/* eslint-disable @typescript-eslint/no-require-imports -- CommonJS isolation harness loads real SDK and production modules. */
const assert=require('node:assert/strict'),path=require('node:path'),fs=require('node:fs');
(async()=>{
 const {runChangeRecovery}=await import('../tools/recover-order-changes.mjs');
 const out=require('./output-directory.cjs')(),repo=fs.realpathSync(path.resolve(__dirname,'..'));
 const args=['--shop','a.myshopify.com','--order','100','--customer','10','--customer-doc','10'];
 const db={collection(){throw Error('VALID_PATH_REACHED_READ_ONLY_DB')}};
 const test=async(name,folder,expected)=>{await assert.rejects(runChangeRecovery(['plan',...args,'--out',path.join(folder,'unwritten-plan.json')],{db}),expected);console.log('PASS '+name)};
 await test('repository root rejected',repo,/PRIVATE_PROJECT_OUTPUT_REQUIRED/);
 await test('repository child rejected',path.join(repo,'tests'),/PRIVATE_PROJECT_OUTPUT_REQUIRED/);
 await test('outside project rejected',path.parse(repo).root,/PRIVATE_PROJECT_OUTPUT_REQUIRED/);
 await test('private evidence sibling accepted without write',out,/VALID_PATH_REACHED_READ_ONLY_DB/);
 assert(!fs.existsSync(path.join(out,'unwritten-plan.json')));
 console.log('TOTAL 4');
})().catch(e=>{console.error(e);process.exitCode=1});
