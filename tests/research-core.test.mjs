import test from 'node:test';
import assert from 'node:assert/strict';
import {homedir} from 'node:os';
import {pathToFileURL} from 'node:url';

const {Research,workdayURLs,workdayJob,htmlEvidence,httpFailure,retryTime,publicAddress}=await import(pathToFileURL(homedir()).href+'/llm-control/research/core.mjs');
const response=(data,status=200,headers={})=>new Response(typeof data==='string'?data:JSON.stringify(data),{status,headers:{'content-type':'application/json',...headers}});
const make=options=>new Research({validate:async u=>u,key:async()=> 'test-key',spacing:0,allowRobots:false,settings:async()=>({search_order:['exa'],allow_exa:true}),...options});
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
 const all=await Promise.all(['a','b','c','d'].map(query=>r.search({query})));assert.equal(calls,1);assert.ok(all.every(x=>x.status==='search_rate_limited'));assert.equal(r.pauses.get('exa'),220000);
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
const all=['keenable','mwmbl','exa'],many=(fetcher,extra={},options={})=>make({settings:async()=>({search_order:all,allow_exa:true,...extra}),fetcher,...options});
const who=url=>all.find(name=>new URL(url).hostname.includes(name));
const good={keenable:{results:[{title:'K',url:'https://k.example/',snippet:'short',published_at:'2026-12-01'}]},mwmbl:[{title:[{value:'M'},{value:'w'}],extract:[{value:'some '},{value:'text'}],url:'https://m.example/'}],exa:{results:[{title:'E',url:'https://e.example/',text:'long'}]}};
test('the first source answers, and the others are not asked',async()=>{
 const asked=[];const r=many(async(url,options)=>{asked.push(who(url));assert.match(options.headers['User-Agent'],/^LocalResearchTool/);return response(good[who(url)]);});
 const result=await r.search({query:'tea',numResults:3});assert.deepEqual(asked,['keenable']);assert.equal(result.mode,'keenable');assert.deepEqual(result.results,[{title:'K',url:'https://k.example/',publishedDate:'2026-12-01',text:'short'}]);assert.equal(result.tried,undefined);
});
test('one after the other takes over, says so, and four workers share it',async()=>{
 const asked=[];const r=many(async url=>{asked.push(who(url));return who(url)==='keenable'?response({},500):response(good[who(url)]);});
 const results=await Promise.all(Array.from({length:4},()=>r.search({query:'tea'})));assert.deepEqual(asked,['keenable','mwmbl']);
 assert.deepEqual(results[0].results,[{title:'Mw',url:'https://m.example/',text:'some text'}]);assert.equal(results[0].tried[0].source,'keenable');assert.match(results[0].evidence,/Mwmbl answered in place of Keenable; it is a small index/);
});
test('a source that asks for a pause gets it, and is asked again afterwards',async()=>{
 let now=100000;const asked=[];const r=many(async url=>{asked.push(who(url));return who(url)==='keenable'&&now<200000?response({},429,{'retry-after':'60'}):response(good[who(url)]);},{},{clock:()=>now});
 assert.equal((await r.search({query:'a'})).mode,'mwmbl');assert.equal((await r.search({query:'b'})).mode,'mwmbl');assert.deepEqual(asked,['keenable','mwmbl','mwmbl']);assert.ok((await r.status()).sources_paused.keenable);
 now=200000;assert.equal((await r.search({query:'c'})).mode,'keenable');assert.deepEqual((await r.status()).sources_paused,{});
});
test('nothing found is told apart from nobody answering; a broken answer counts as a failure',async()=>{
 const empty={keenable:{results:[]},mwmbl:[],exa:{results:[]}};
 assert.equal((await many(async url=>response(empty[who(url)])).search({query:'x'})).status,'no_results');
 const partly=await many(async url=>who(url)==='mwmbl'?response([]):response({},503)).search({query:'x'});assert.equal(partly.status,'no_results');assert.match(partly.detail,/not every source answered/);
 const none=await many(async()=>response('<html>')).search({query:'x'});assert.equal(none.status,'search_unavailable');assert.equal(none.tried.length,3);
});
test('only http(s) addresses, each once, and no more than asked for',async()=>{
 const results=['https://a.example/','javascript:alert(1)','https://a.example/','https://b.example/','https://c.example/'].map(url=>({title:'t',url}));
 assert.deepEqual((await many(async()=>response({results})).search({query:'x',numResults:2})).results.map(x=>x.url),['https://a.example/','https://b.example/']);
});
test('free credit exhaustion stops fallback calls until next month',async()=>{
 let calls=0,now=Date.UTC(2026,9,2);const r=make({clock:()=>now,fetcher:async()=>{calls++;return response({},402);}});
 assert.equal((await r.search({query:'a'})).status,'free_credits_exhausted');assert.equal((await r.search({query:'b'})).status,'free_credits_exhausted');assert.equal(calls,1);
 now=Date.UTC(2026,10,1);await r.search({query:'c'});assert.equal(calls,2);
});
test('Exa is asked only when it is allowed; cancelled means nobody is asked',async()=>{
 const asked=[];const r=many(async url=>{asked.push(who(url));return response({},500);},{allow_exa:false});assert.equal((await r.search({query:'x'})).status,'search_unavailable');assert.deepEqual(asked,['keenable','mwmbl']);
 const late=new AbortController(),stopped=many(async()=>{late.abort();throw Error('aborted');});assert.equal((await stopped.search({query:'y'},late.signal)).status,'cancelled');
});
test('the text of a page: code as it is, one line per table row, no menus', () => {
 const page=body=>htmlEvidence(`<html><head><title>T</title></head><body>${body}</body></html>`,'https://a.example/').text;
 const text=page('<nav><a href="/x">Home</a> <a href="/y">Shop</a></nav><main><h1>Guide</h1><pre>def f():\n    if x:\n        return 1\n</pre><table><tr><th>Plan</th><th>Price</th></tr><tr><td>Small</td><td>$5 \n a month</td></tr></table><p>Long enough to be the page itself.</p></main><footer>Imprint</footer>');
 assert.match(text,/```\ndef f\(\):\n    if x:\n        return 1\n```/);assert.match(text,/Plan \| Price/);assert.match(text,/Small \| \$5 a month/);assert.doesNotMatch(text,/Shop|Imprint/);
 assert.match(page('<nav>'+'<p>All of the content is in here.</p>'.repeat(9)+'</nav><p>x</p>'),/All of the content/,'a site that wraps everything in a menu');
 assert.match(page('<nav><h1>Title in a menu</h1></nav><p>text</p>'),/Title in a menu/);
});
