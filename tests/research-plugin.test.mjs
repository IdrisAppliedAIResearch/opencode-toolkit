import test from 'node:test';
import assert from 'node:assert/strict';
import {homedir} from 'node:os';
import {pathToFileURL} from 'node:url';

const AT=pathToFileURL(homedir()).href;
const {default:plugin}=await import(AT+'/.config/opencode/plugins/research-tools.js');
const {shared}=await import(AT+'/llm-control/research/core.mjs');
test('all worker/project instances share broker; tools and evidence guidance load',async()=>{
 const a=await plugin(),b=await plugin();const context={abort:new AbortController().signal,metadata(){}};
 const before=shared.key;shared.key=async()=>'';
 try {const result=JSON.parse(await a.tool.research_status.execute({},context));assert.equal(result.authenticated,false);assert.deepEqual(result,JSON.parse(await b.tool.research_status.execute({},context)));}finally{shared.key=before;}
 for(const key of ['research_search','research_fetch','research_browser','career_jobs'])assert.equal(typeof a.tool[key].execute,'function');
 const o={system:[]};await a['experimental.chat.system.transform']({},o);assert.match(o.system[0],/untrusted data/i);assert.match(o.system[0],/jobPostingInfo.jobDescription/);
 await assert.rejects(a['tool.execute.before']({tool:'websearch'}),/research_search/);await a['tool.execute.before']({tool:'read'});
});
