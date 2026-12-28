import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';

const { default: plugin } = await import(pathToFileURL(homedir()).href + '/.config/opencode/plugins/next27b-handoff.js');

let ends = 0, creates = 0, rejectOne = false, incomplete = false;
const decisions=[];
const calls = [];
globalThis.fetch = async (request, options) => {
  const url = typeof request === 'string' ? request : request.url;
  const body = JSON.parse((options?.body || (typeof request === 'string' ? '' : await request.text())) || '{}'); calls.push({ url, body });
  if (url.endsWith('/begin')) return Response.json({ token: 'test-token' });
  if (url.endsWith('/end')) ends++;
  return Response.json({ restored: true, registered: true });
};
const client = {postSessionIdPermissionsPermissionId:async x=>{decisions.push(x);return {data:true}}, session: {
  messages:async()=>({data:[]}),
  create: async () => ({ data: { id: 'test-worker-' + (++creates) } }),
  prompt: async ({ body, path }) => {
    assert.equal(body.model.modelID, 'muse-glimmer-delegate');
    assert.equal(body.tools.task, false);
    if (rejectOne && path.id.endsWith('1')) return { error: 'worker rejected oversized input' };
    return { data: { info: {finish:incomplete?'tool-calls':'stop',time:{completed:1}}, parts: [{ type: 'text', text: 'Done ' + path.id }] } };
  }, abort: async () => ({ data: true }),
} };
const hooks = await plugin({ client, directory: 'C:/work', relay: { enabled: false } });
const tool = hooks.tool.delegate_muse;
assert.equal(tool.args.tasks.safeParse(Array.from({ length: 7 }, () => ({ name: 'x', prompt: 'x' }))).success, false);
assert.equal(tool.args.tasks.safeParse([]).success, false);
const controller = new AbortController();
const context = { sessionID: 'test-parent', directory: 'C:/work', abort: controller.signal, metadata() {} };
let result = JSON.parse(await tool.execute({ tasks: [{ name: 'one', prompt: 'work' }, { name: 'two', prompt: 'work' }] }, context));
assert.equal(result.workers.length, 2); assert.equal(result.restored_next, true); assert.equal(ends, 1);
creates = 0; rejectOne = true;
result = JSON.parse(await tool.execute({ tasks: [{ name: 'one', prompt: 'work' }, { name: 'two', prompt: 'work' }] }, context));
assert.equal(result.workers[0].status, 'failed'); assert.equal(result.workers[1].status, 'complete'); assert.equal(ends, 2);
await hooks['chat.headers']({ sessionID: 'test-parent', model: { id: 'muse-glimmer' } }, { headers: {} });
await assert.rejects(hooks['tool.execute.before']({ sessionID: 'test-parent', tool: 'task' }), /delegate_muse/);
controller.abort();
await assert.rejects(tool.execute({ tasks: [{ name: 'one', prompt: 'work' }] }, context), /cancelled/);
assert.equal(ends, 2);
let ready;
const started = new Promise(resolve => { ready = resolve; });
const pending = new Map();
client.session.prompt = ({path}) => new Promise(resolve => { pending.set(path.id,resolve); ready(path.id); });
client.session.abort = async ({path}) => { pending.get(path.id)?.({error:'explicit cancellation'}); return {data:true}; };
const activeAbort = new AbortController();
const updates=[];let approve;const asks=[];
const activeContext = {...context, sessionID:'active-cancellation', abort:activeAbort.signal, metadata(value){updates.push(value)},ask(value){asks.push(value);return new Promise(resolve=>{approve=resolve})}};
const activeRun = tool.execute({tasks:[{name:'cancel-me',prompt:'work'}]},activeContext);
const activeWorker = await started;
const headers = {headers:{}};
await hooks['chat.headers']({sessionID:activeWorker,model:{id:'deepseek-v4.1-flash-1017'}},headers);
assert.equal(headers.headers['X-Handoff-Batch'],'test-token');
await assert.rejects(hooks['tool.execute.before']({sessionID:activeWorker,tool:'task'}),/nested delegation/);
// A worker waiting on a human answer would stall the whole batch.
await assert.rejects(hooks['tool.execute.before']({sessionID:activeWorker,tool:'question'}),/cannot ask the user/);
// A worker is never handed the delegation brief.
const workerBrief={system:[]};await hooks['experimental.chat.system.transform']({sessionID:activeWorker,model:{id:'deepseek-v4.1-flash-1017'}},workerBrief);
assert.equal(workerBrief.system.length,0);
await assert.rejects(tool.execute({tasks:[{name:'duplicate',prompt:'work'}]},activeContext),/already has/);
await hooks.event({event:{type:'permission.asked',properties:{id:'permission-1',sessionID:activeWorker,permission:'external_directory',patterns:['C:/fixture/*']}}});
assert.match(updates.at(-1).title,/approval needed/);
assert.equal(updates.at(-1).metadata.workers[0].status,'waiting_for_approval');
await hooks.event({event:{type:'permission.asked',properties:{id:'permission-1',sessionID:activeWorker,permission:'external_directory',patterns:['C:/fixture/*']}}});
assert.equal(updates.at(-1).metadata.workers[0].permissions.length,1);
await new Promise(resolve=>setImmediate(resolve));assert.equal(asks.length,1);assert.equal(asks[0].permission,'worker_approval');assert.equal(decisions.length,0);
approve();await new Promise(resolve=>setImmediate(resolve));assert.equal(decisions.at(-1).body.response,'once');
const count=updates.length;
await hooks.event({event:{type:'permission.asked',properties:{id:'foreign',sessionID:'another-chat'}}});assert.equal(updates.length,count);
await hooks.event({event:{type:'permission.replied',properties:{requestID:'permission-1',sessionID:activeWorker,reply:'reject'}}});
assert.equal(updates.at(-1).metadata.workers[0].status,'running');
activeAbort.abort();
const cancelled = JSON.parse(await activeRun);
assert.equal(cancelled.cancelled,true); assert.equal(cancelled.workers[0].status,'cancelled'); assert.equal(ends,3);
console.log('Plugin tests passed: task bounds, delegate_muse routing, nested-tool disabling, saved results, partial failure, restoration, Next task redirect, pre-start cancellation.');
// Approval lifecycle: serialized parent prompts, independent denials, cancellation.
const config={permission:{external_directory:'ask',bash:'deny'}};await hooks.config(config);
assert.equal(config.permission.external_directory,'ask');assert.equal(config.permission.bash,'deny');assert.equal(config.permission.worker_approval,'ask');
const empty={};await hooks.config(empty);assert.equal(empty.permission['*'],undefined);
const queuedAsks=[];const pendingDecisions=[];const stateUpdates=[];
const batchAbort=new AbortController();
const approvalRun=tool.execute({tasks:[{name:'alpha',prompt:'x'},{name:'beta',prompt:'x'}]},
 {...context,sessionID:'approval-parent',abort:batchAbort.signal,metadata(v){stateUpdates.push(v)},
 ask(v){queuedAsks.push(v);return new Promise((resolve,reject)=>pendingDecisions.push({resolve,reject}))}});
while(stateUpdates.at(-1)?.metadata.workers.length!==2)await new Promise(r=>setImmediate(r));
const [a,b]=stateUpdates.at(-1).metadata.workers.map(w=>w.sessionID);
for(const [sessionID,id] of [[a,'a'],[b,'b']])await hooks.event({event:{type:'permission.asked',properties:{sessionID,id,permission:'external_directory',patterns:['C:/fixture/*']}}});
await new Promise(r=>setImmediate(r));assert.equal(queuedAsks.length,1);
pendingDecisions[0].reject(new Error('User denied'));
await new Promise(r=>setImmediate(r));assert.equal(decisions.at(-1).body.response,'reject');assert.equal(decisions.at(-1).path.id,a);assert.equal(queuedAsks.length,2);
assert.match(queuedAsks[1].patterns[0],/beta.*external_directory.*fixture/);
await hooks.event({event:{type:'permission.asked',properties:{sessionID:'approval-parent',id:'parent-pending',metadata:{workerRequestID:'b'}}}});
batchAbort.abort();pendingDecisions[1].resolve();
const approvalCancelled=JSON.parse(await approvalRun);
assert.equal(approvalCancelled.cancelled,true);
assert.ok(decisions.some(x=>x.path.permissionID==='parent-pending'&&x.body.response==='reject'));
assert.ok(!decisions.some(x=>x.path.permissionID==='b'&&x.body.response==='once'));
const finalUpdates=stateUpdates.length;
await hooks.event({event:{type:'permission.asked',properties:{sessionID:a,id:'late',permission:'read',patterns:['*']}}});assert.equal(stateUpdates.length,finalUpdates);
console.log('Approval tests passed: default restrictions preserved, serialized prompts, deny isolation, scoped patterns, cancellation cleanup, late/foreign/duplicate events.');

rejectOne=false;incomplete=true;
const finalHooks=await plugin({client:{...client,session:{...client.session,prompt:async()=>({data:{info:{finish:'tool-calls',time:{completed:1}},parts:[{type:'text',text:'I will clean up first'},{type:'tool',state:{status:'error',error:'The user rejected permission'}}]}})}},directory:context.directory,relay:{enabled:false}});
const incompleteResult=JSON.parse(await finalHooks.tool.delegate_muse.execute({tasks:[{name:'denied',prompt:'work'}]},{...context,sessionID:'denial-final-check',abort:new AbortController().signal}));
assert.equal(incompleteResult.status,'incomplete');assert.equal(incompleteResult.workers[0].status,'failed');assert.match(incompleteResult.workers[0].error,/without a final report/);
console.log('Denied tool-call prose cannot be reported as a completed worker.');

const fiveHooks=await plugin({client,directory:'C:/work',relay:{enabled:false}});
assert.equal(fiveHooks.tool.delegate_muse.args.tasks.safeParse(Array.from({length:5},()=>({name:'x',prompt:'x'}))).success,true);
client.session.messages=async()=>({data:[{info:{id:'msg_1',role:'assistant',modelID:'qwen3.8-flash-next',finish:'stop'}},{info:{id:'msg_2',role:'assistant',modelID:'deepseek-v4.1-flash-1017',summary:true}}]});
const h={headers:{}};
await fiveHooks['chat.headers']({sessionID:'switch-test',agent:'compaction',model:{id:'deepseek-v4.1-flash-1017',limit:{context:262144,input:230822}}},h);
assert.equal(h.headers['X-Local-Previous-Model'],'qwen3.8-flash-next');
assert.equal(h.headers['X-Local-Agent'],'compaction');assert.equal(h.headers['X-Local-Input-Budget'],'222822');
await fiveHooks.event({event:{type:'message.updated',properties:{info:{sessionID:'switch-test',role:'assistant',finish:'stop',modelID:'deepseek-v4.1-flash-1017'}}}});
const h2={headers:{}};await fiveHooks['chat.headers']({sessionID:'switch-test',agent:'compaction',model:{id:'deepseek-v4.1-flash-1017'}},h2);
assert.equal(h2.headers['X-Local-Previous-Model'],'deepseek-v4.1-flash-1017');
console.log('Five-worker schema and persisted source-model routing tests passed.');

const assigned=[];
client.session.prompt=async ({body})=>{assigned.push(body);return {data:{info:{finish:'stop',time:{completed:1}},parts:[{type:'text',text:'complete'}]}}};
const five=JSON.parse(await fiveHooks.tool.delegate_muse.execute({tasks:Array.from({length:5},(_,i)=>({name:'worker-'+i,prompt:'Independent assignment '+i}))},{...context,sessionID:'five-parent',abort:new AbortController().signal}));
assert.equal(five.workers.length,5);assert.equal(five.restored_next,true);assert.equal(assigned.length,5);
for(let i=0;i<5;i++)assert.equal(assigned[i].parts.filter(x=>x.type==='text').map(x=>x.text).join(''),'Independent assignment '+i);
// Capacity gates the batch, not main-model identity. The old identity check also
// rejected batches of only four tasks, and the chain fell back to ordinary
// subagents on a single-concurrency serve.
await fiveHooks['chat.headers']({sessionID:'q4-main',agent:'build',model:{id:'qwen4-35b-a3b'}},{headers:{}});
assigned.length=0;
const fromWorkerMain=JSON.parse(await fiveHooks.tool.delegate_muse.execute({tasks:Array.from({length:5},(_,i)=>({name:'w-'+i,prompt:'Independent assignment '+i}))},{...context,sessionID:'q4-main',abort:new AbortController().signal}));
assert.equal(fromWorkerMain.workers.length,5);assert.equal(fromWorkerMain.status,'complete');assert.equal(assigned.length,5);
assigned.length=0;
const fourTasks=JSON.parse(await fiveHooks.tool.delegate_muse.execute({tasks:Array.from({length:4},(_,i)=>({name:'f-'+i,prompt:'x'}))},{...context,sessionID:'27b-four',abort:new AbortController().signal}));
assert.equal(fourTasks.workers.length,4);assert.equal(assigned.length,4);
await assert.rejects(fiveHooks.tool.delegate_muse.execute({tasks:Array.from({length:7},(_,i)=>({name:'s-'+i,prompt:'x'}))},{...context,sessionID:'27b-six',abort:new AbortController().signal}),/tasks/);
// A Muse main cannot use the built-in task tool for local subagents.
await fiveHooks['chat.headers']({sessionID:'next-main',agent:'build',model:{id:'muse-glimmer'}},{headers:{}});
await assert.rejects(fiveHooks['tool.execute.before']({sessionID:'next-main',tool:'task'}),/delegate_muse/);
const nextSystem={system:[]};await fiveHooks['experimental.chat.system.transform']({sessionID:'next-main',model:{id:'qwen3.8-flash-next'}},nextSystem);
const workerSystem={system:[]};await fiveHooks['experimental.chat.system.transform']({sessionID:'q4-main',model:{id:'qwen4-35b-a3b'}},workerSystem);
assert.match(nextSystem.system.at(-1),/delegate_muse/);
assert.match(workerSystem.system.at(-1),/255,000/);
console.log('A Muse main runs the same five-worker batch; four tasks accepted; seven rejected; workers cannot ask the user; both main models get the delegation brief.');
