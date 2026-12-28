import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const PLUGIN=pathToFileURL(os.homedir()).href+'/.config/opencode/plugins/removal-approvals.js';
const {default:plugin}=await import(PLUGIN);
const hooks=await plugin();const before=(tool,args)=>hooks['tool.execute.before']({tool,sessionID:'test'},{args});
for(const command of ['Remove-Item -LiteralPath C:\\test.txt','rm -rf test','cmd /c del test','git clean -fd','python -c "import os; os.remove(\'test\')"','Invoke-RestMethod -Method DELETE https://example.invalid/item']){
  await assert.rejects(before('bash',{command}),/Deletion requires approval/);
}
for(const command of ['Get-Content C:\\outside\\test.txt','Write-Output confirm','git status','Get-Process','Stop-Process -Id 123'])await before('bash',{command});
await assert.rejects(before('apply_patch',{patchText:'*** Begin Patch\n*** Delete File: test.txt\n*** End Patch'}),/Deletion requires/);
await before('edit',{filePath:'test.txt',oldString:'old',newString:''});
const config={permission:{external_directory:'ask'},agent:{general:{permission:'ask'}}};await hooks.config(config);
assert.deepEqual(config,{permission:{external_directory:'ask',deletion:'ask'},agent:{general:{permission:{'*':'ask',deletion:'ask'}}}});
let asked=0;
await assert.rejects(hooks.tool.approved_removal.execute({command:'Write-Output should-not-run',reason:'test'},{directory:process.cwd(),abort:new AbortController().signal,ask:async()=>{asked++;throw Error('denied');}}),/denied/);
assert.equal(asked,1);
const result=await hooks.tool.approved_removal.execute({command:'Write-Output approval-path-verified',reason:'Harmless test'},{directory:process.cwd(),abort:new AbortController().signal,ask:async r=>{assert.equal(r.permission,'deletion');assert.deepEqual(r.always,[]);}});
assert.match(result,/approval-path-verified/);
for(const [command,pattern] of [
  ["Remove-Item -LiteralPath 'C:\\a.txt','C:\\b.txt'",/Bundled removal rejected: 2 targets/],
  ["Remove-Item 'C:\\a.txt'; Remove-Item 'C:\\b.txt'",/Bundled removal rejected: 2 separate deletion statements/],
  ["rm -rf a.txt b.txt",/Bundled removal rejected: 2 targets/],
  ["Remove-Item -LiteralPath 'C:\\a.txt' & Remove-Item 'C:\\b.txt'",/Bundled removal rejected: 2 separate deletion statements/],
  ["Remove-Item -Path 'C:\\x\\*'",/Wildcard\/glob target rejected/],
  ["git rm a b",/Bundled removal rejected: 2 targets/],
  ["del a,b",/Bundled removal rejected: 2 targets/],
  ["Remove-Item -Recurse 'C:\\scratch\\a' 'C:\\scratch\\b'",/Bundled removal rejected: 2 targets/]
]){
  let reachedAsk=false;
  let err;
  try{
    await hooks.tool.approved_removal.execute({command,reason:'bundled test'},{directory:process.cwd(),abort:new AbortController().signal,ask:async()=>{reachedAsk=true;throw Error('must not ask');}});
  }catch(e){err=e;}
  assert.equal(reachedAsk,false,'approval prompt must not be reached for: '+command);
  assert.match(String(err),pattern,'expected rejection for: '+command);
}
// Pre-approved scratch-root deletions run without a prompt, so that a run
// that nobody watches does not stall: a single explicit target inside
// %LOCALAPPDATA%\Temp\opencode executes directly, in both file and folder forms.
{
  let reachedAsk=0;
  const out=await hooks.tool.approved_removal.execute({command:`Remove-Item -LiteralPath '${process.env.LOCALAPPDATA}\\Temp\\opencode\\no-such-target.txt' -ErrorAction SilentlyContinue`,reason:'scratch cleanup'},{directory:process.cwd(),abort:new AbortController().signal,ask:async()=>{reachedAsk++;throw Error('must not ask');}});
  assert.equal(reachedAsk,0,'scratch-root file deletion must not prompt');
  assert.match(out,/Pre-approved scratch-root deletion: target already absent/);
}
{
  let reachedAsk=0;
  const out=await hooks.tool.approved_removal.execute({command:`Remove-Item -Recurse '${process.env.LOCALAPPDATA}\\Temp\\opencode\\no-such-dir' -ErrorAction SilentlyContinue`,reason:'scratch cleanup'},{directory:process.cwd(),abort:new AbortController().signal,ask:async()=>{reachedAsk++;throw Error('must not ask');}});
  assert.equal(reachedAsk,0,'scratch-root folder deletion must not prompt');
  assert.match(out,/Pre-approved scratch-root deletion: target already absent/);
}
// Deletions that are not a single explicit scratch target still ask.
for(const command of [
  "Remove-Item -LiteralPath 'C:\\Users\\you\\Desktop\\definitely-not-scratch.txt' -ErrorAction SilentlyContinue",
  'git clean -fd',
  "python -c \"import os; os.remove('tmp.txt')\"",
  'Clear-RecycleBin'
]){
  let reachedAsk=0;
  await assert.rejects(hooks.tool.approved_removal.execute({command,reason:'single-target test'},{directory:process.cwd(),abort:new AbortController().signal,ask:async r=>{reachedAsk++;assert.equal(r.permission,'deletion');throw Error('stop-before-run');}}),/stop-before-run/);
  assert.equal(reachedAsk,1);
}
// OPENCODE_SCRATCH_ROOTS extends the pre-approved roots (fresh module instance).
{
  const scratch=path.join(os.tmpdir(),`open-scratch-${Date.now()}`);
  fs.mkdirSync(scratch,{recursive:true});
  const target=path.join(scratch,'inner.txt');
  fs.writeFileSync(target,'scratch');
  process.env.OPENCODE_SCRATCH_ROOTS=scratch;
  const mod=await import(PLUGIN+'?scratch-root-test');
  const fresh=await mod.default();
  delete process.env.OPENCODE_SCRATCH_ROOTS;
  const out=await fresh.tool.approved_removal.execute({command:`Remove-Item -LiteralPath '${target}' -ErrorAction SilentlyContinue`,reason:'env scratch'},{directory:process.cwd(),abort:new AbortController().signal,ask:async()=>{throw Error('must not ask');}});
  assert.match(out,/Pre-approved scratch-root deletion \(no prompt\)/);
  assert.match(out,/Exit code: 0/);
  assert.equal(fs.existsSync(target),false,'env scratch target was removed');
  const again=await fresh.tool.approved_removal.execute({command:`Remove-Item -LiteralPath '${target}' -ErrorAction SilentlyContinue`,reason:'env scratch replay'},{directory:process.cwd(),abort:new AbortController().signal,ask:async()=>{throw Error('must not ask');}});
  assert.match(again,/target already absent/,'replay of an absent scratch target is a no-op');
  let reachedAsk=0;
  await assert.rejects(fresh.tool.approved_removal.execute({command:"Remove-Item -LiteralPath 'C:\\outside\\still-asks.txt' -ErrorAction SilentlyContinue",reason:'outside env root'},{directory:process.cwd(),abort:new AbortController().signal,ask:async()=>{reachedAsk++;throw Error('stop-before-run');}}),/stop-before-run/);
  assert.equal(reachedAsk,1);
}
console.log('Removal approvals passed: directory access, ordinary commands, deletion detection, denied execution, approved execution, single-target rule, worker policy, pre-approved scratch roots.');
