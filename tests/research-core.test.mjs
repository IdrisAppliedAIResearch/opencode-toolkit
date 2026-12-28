import test from 'node:test';
import assert from 'node:assert/strict';
import {homedir} from 'node:os';
import {pathToFileURL} from 'node:url';

const {Research,workdayURLs,workdayJob,htmlEvidence,httpFailure,retryTime,publicAddress}=await import(pathToFileURL(homedir()).href+'/llm-control/research/core.mjs');
const response=(data,status=200,headers={})=>new Response(typeof data==='string'?data:JSON.stringify(data),{status,headers:{'content-type':'application/json',...headers}});
const make=options=>new Research({validate:async u=>u,key:async()=> 'test-key',spacing:0,allowRobots:false,settings:async()=>({search_provider:'exa',allow_exa:true}),...options});
test('concurrent worker queries share one request and cached evidence',async()=>{
 let calls=0;const r=make({fetcher:async()=>{calls++;await new Promise(r=>setTimeout(r,20));return response({results:[{url:'https://example.com',text:'Lead'}]});}});
 const all=await Promise.all(Array.from({length:4},()=>r.search({query:'  Tea pots  '})));
 assert.equal(calls,1);assert.ok(all.every(x=>x.status==='ok'));assert.equal((await r.search({query:'tea pots'})).cached,true);assert.equal(calls,1);
});
test('different queries are serialized',async()=>{
 let active=0,max=0;const r=make({fetcher:async()=>{active++;max=Math.max(max,active);await new Promise(r=>setTimeout(r,5));active--;return response({results:[]});}});
 await Promise.all(['a','b','c','d'].map(query=>r.search({query})));assert.equal(max,1);
});
test('429 creates shared cooldown; no workers hit provider during it',async()=>{
 let calls=0,now=100000;const r=make({clock:()=>now,fetcher:async()=>{calls++;return response({},429,{'retry-after':'120'});}});
 const all=await Promise.all(['a','b','c','d'].map(query=>r.search({query})));assert.equal(calls,1);assert.ok(all.every(x=>x.status==='search_rate_limited'));assert.equal(r.searchUntil,220000);
 now=221000;await r.search({query:'e'});assert.equal(calls,2);
});
test('failed searches are not cached as successful results; auth error is no block by the site',async()=>{
 const r=make({fetcher:async()=>response({},401)});assert.equal((await r.search({query:'x'})).status,'search_auth_error');assert.equal(r.cache.size,0);
});
test('HTTP-date Retry-After and cache bound',()=>{
 assert.equal(retryTime(new Date(200000).toUTCString(),100000),100000);const r=make();for(let i=0;i<80;i++)r.cache.set(i,{});r.trim(r.cache,64);assert.equal(r.cache.size,64);
});
test('Workday tenant excludes wd shard; exact location and site case preserved',()=>{
 const r=workdayURLs('https://example.wd5.myworkdayjobs.com/en-US/external_board/job/Some-Town/R_123');
 assert.equal(r.detail,'https://example.wd5.myworkdayjobs.com/wday/cxs/example/external_board/job/Some-Town/R_123');
 assert.throws(()=>workdayURLs('https://example.com/jobs'));assert.throws(()=>workdayURLs('https://a.wd1.myworkdayjobs.com/wday/cxs/a/b/jobs'));
});
test('Workday parses jobDescription, dates, canApply; missing description is not verified',()=>{
 const result=workdayJob({jobPostingInfo:{title:'Baker',jobDescription:'<p>Bread + two cakes</p>',startDate:'2026-09-23',postedOn:'9 days ago',canApply:false}},'https://example.com/job');
 assert.equal(result.description,'Bread + two cakes');assert.equal(result.canApply,false);assert.equal(result.postedOn,'9 days ago');
 assert.equal(workdayJob({jobPostingInfo:{title:'Baker',description:'wrong field'}},'x').status,'invalid_response');
});
test('Workday list uses POST and builds canonical board URL from externalPath',async()=>{
 const r=make({fetcher:async(url,options)=>{assert.equal(url,'https://a.wd1.myworkdayjobs.com/wday/cxs/a/External/jobs');assert.equal(options.method,'POST');assert.equal(JSON.parse(options.body).offset,20);return response({total:1,jobPostings:[{title:'Baker',externalPath:'/job/Some-Town/R_123'}]});}});
 const result=await r.career({url:'https://a.wd1.myworkdayjobs.com/en-US/External',offset:20});assert.equal(result.jobs[0].url,'https://a.wd1.myworkdayjobs.com/External/job/Some-Town/R_123');
});
test('HTML extraction retains source text, links and structured JobPosting',()=>{
 const e=htmlEvidence('<html><head><title>Role</title><script type="application/ld+json">{"@graph":[{"@type":"JobPosting","title":"Baker"}]}</script></head><body><h1>Baker</h1><p>Bread + two cakes</p><a href="/apply">Apply</a><script>secret()</script></body></html>','https://example.com/job');assert.equal(e.jobs[0].title,'Baker');assert.match(e.text,/Bread \+ two cakes/);assert.ok(!e.text.includes('secret'));assert.equal(e.links[0].url,'https://example.com/apply');
});
test('403 cannot be retried through browser fallback',async()=>{
 let calls=0,launched=0;const r=make({fetcher:async()=>{calls++;return response('',403)},browserFactory:async()=>{launched++;throw Error('must not launch');}});
 assert.equal((await r.page('https://example.com/job')).status,'access_denied');assert.equal((await r.browser('https://example.com/job')).status,'access_denied');assert.equal(calls,1);assert.equal(launched,0);
});
test('robots disallow prevents fetch and browser',async()=>{
 let calls=0;const r=make({allowRobots:true,fetcher:async()=>{calls++;return response('User-agent: *\nDisallow: /jobs');}});
 assert.equal((await r.page('https://example.com/jobs')).status,'robots_disallowed');assert.equal((await r.browser('https://example.com/jobs')).status,'robots_disallowed');assert.equal(calls,1);
});
test('challenge page is distinguished from successful evidence',async()=>{
 const r=make({fetcher:async()=>response('<html><head><title>Just a moment</title></head><body>Verify you are human</body></html>',200,{'content-type':'text/html'})});assert.equal((await r.page('https://example.com')).status,'access_challenge');
});
test('private targets, error codes, and cancelled requests',async()=>{
 for(const ip of ['127.0.0.1','10.0.0.1','169.254.169.254','192.168.1.1','::1','::ffff:127.0.0.1','fd01::1'])assert.equal(publicAddress(ip),false,ip);
 assert.equal(publicAddress('8.8.8.8'),true);assert.equal(httpFailure(422),'invalid_request');assert.equal(httpFailure(410),'gone');
 const r=make({fetcher:()=>{throw Error('must not fetch')}});assert.equal((await r.search({query:'x'},AbortSignal.abort())).status,'cancelled');
});
test('browser search succeeds without any Exa request',async()=>{
 const r=make({settings:async()=>({search_provider:'browser',allow_exa:true,exa_fallback:true}),fetcher:()=>{throw Error('No API request expected');}});
 r.browser=async()=>({status:'ok',retrieved_at:'now',text:'Search leads',result_links:[{text:'Official page',url:'https://example.com/job'}]});
 const result=await r.search({query:'tea'});assert.equal(result.mode,'browser');assert.equal(r.counts.search_requests,0);
});
test('four workers share browser failure and one authenticated fallback without deadlock',async()=>{
 let browserCalls=0,exaCalls=0;const r=make({settings:async()=>({search_provider:'browser',allow_exa:true,exa_fallback:true}),fetcher:async()=>{exaCalls++;return response({results:[{url:'https://example.com/job'}]});}});
 r.browser=async()=>{browserCalls++;return failBrowser();};
 function failBrowser(){return {status:'browser_error',detail:'test unavailable'};}
 const results=await Promise.all(Array.from({length:4},()=>r.search({query:'tea'})));assert.equal(browserCalls,1);assert.equal(exaCalls,1);assert.ok(results.every(x=>x.mode==='authenticated'));assert.equal(results[0].fallback_from.status,'browser_error');
});
test('free credit exhaustion stops fallback calls until next month',async()=>{
 let calls=0,now=Date.UTC(2026,9,2);const r=make({clock:()=>now,fetcher:async()=>{calls++;return response({},402);}});
 assert.equal((await r.search({query:'a'})).status,'free_credits_exhausted');assert.equal((await r.search({query:'b'})).status,'free_credits_exhausted');assert.equal(calls,1);
 now=Date.UTC(2026,10,1);await r.search({query:'c'});assert.equal(calls,2);
});
test('no fallback when disabled or cancelled',async()=>{
 const r=make({settings:async()=>({search_provider:'browser',allow_exa:false,exa_fallback:true}),fetcher:()=>{throw Error('API must not run')}});r.browser=async()=>({status:'browser_error'});assert.equal((await r.search({query:'x'})).status,'browser_error');
});
