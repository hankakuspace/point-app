/* eslint-disable @typescript-eslint/no-require-imports -- CommonJS isolation harness loads real SDK and production modules. */
const fs=require('node:fs'),path=require('node:path'),{spawnSync}=require('node:child_process');
const repo=path.resolve(__dirname,'..');process.chdir(repo);
const selected=process.argv.slice(2),full=selected.includes('--all'),stability=selected.includes('--stability');
const base=process.env.POINTMAN_TEST_OUTPUT_DIR||path.join(repo,'..','test-evidence','phase5-order-adjustment-20261214',new Date().toISOString().replace(/[:.]/g,'-'));
fs.mkdirSync(base,{recursive:true});process.env.POINTMAN_TEST_OUTPUT_DIR=base;require('./output-directory.cjs')();
const suites=[['emergency-regression',null,21],['token-continuity-regression',null,28],['id-token-regression',null,91],['pending-presentation',null,12],['firestore-emulator','regression',18],['functional-emulator','regression',9],['recovery-emulator','regression',27],['admin-adjustment-emulator','admin-adjustments',43],['csv-concurrency-emulator','admin-adjustments',18],['order-recalculation',null,47],['order-snapshot',null,16],['order-recalculation-emulator','phase5',33],['order-change-recovery','phase5',15],['readonly-shopify-metadata',null,6],['api-version-compatibility',null,9],['purchase-version-emulator','api-migration',2],['csv-retry-additional','admin-adjustments',17],['plan-output-policy',null,4],['cli-audit-split','split-cli',9],['order-reversal',null,30],['order-reversal-snapshot',null,19],['order-reversal-emulator','phase6',37]];
const results=[];
function run(name,project,count,extra={},folder=name){
 const out=path.join(base,folder);fs.mkdirSync(out,{recursive:true});
 const env={...process.env,FIRESTORE_EMULATOR_HOST:'127.0.0.1:8787',FIREBASE_PROJECT_ID:'demo-pointman-'+(project||'regression'),POINTMAN_TEST_OUTPUT_DIR:out,...extra};
 for(const key of ['GOOGLE_APPLICATION_CREDENTIALS','FIREBASE_PRIVATE_KEY','FIREBASE_CLIENT_EMAIL','SHOPIFY_ACCESS_TOKEN','VERCEL_TOKEN','SHOPIFY_API_SECRET','SHOPIFY_API_KEY'])delete env[key];
 const result=spawnSync(process.execPath,[path.join(__dirname,name+'.cjs')],{cwd:repo,env,encoding:'utf8',timeout:240000});
 fs.writeFileSync(path.join(out,'output.txt'),(result.stdout||'')+(result.stderr||''));
 const passed=name==='token-continuity-regression'?Number(result.stdout?.match(/# pass (\d+)/)?.[1]||0):(result.stdout||'').split('\n').filter(l=>l.startsWith('PASS ')).length;
 const row={name,exit:result.status,passed,expected:count};results.push(row);console.log(JSON.stringify(row));
 fs.writeFileSync(path.join(base,'results.json'),JSON.stringify(results,null,2));
 if(result.status!==0||passed!==count)throw Error('SUITE_FAILED: '+name);
}
try{
 if(stability){for(let i=0;i<30;i++)run('csv-stability-case','admin-adjustments',1,{CSV_CASE_FILTER:'CSV and individual adjustment same free reason preserve both'},'stability-'+i)}
 else for(const [name,project,count] of suites)if((full&&!['plan-output-policy','cli-audit-split'].includes(name))||selected.includes(name))run(name,project,count);
 if(!results.length)throw Error('SELECT_--all_OR_SUITE');
 console.log('TOTAL '+results.reduce((n,x)=>n+x.passed,0));
}catch(error){console.error(error.message);process.exitCode=1}
