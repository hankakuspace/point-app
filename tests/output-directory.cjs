/* eslint-disable @typescript-eslint/no-require-imports -- CommonJS isolation harness loads real SDK and production modules. */
const fs=require('node:fs'),path=require('node:path');
module.exports=function(){
 const value=process.env.POINTMAN_TEST_OUTPUT_DIR;
 if(!value||!path.isAbsolute(value))throw Error('EXPLICIT_TEST_OUTPUT_REQUIRED');
 const output=fs.realpathSync(value),repo=fs.realpathSync(path.resolve(__dirname,'..'));
 if(output===repo||output.startsWith(repo+path.sep)&&!output.startsWith(path.join(repo,'tests','.artifacts')+path.sep))throw Error('PRIVATE_OR_IGNORED_TEST_OUTPUT_REQUIRED');
 return output;
};
