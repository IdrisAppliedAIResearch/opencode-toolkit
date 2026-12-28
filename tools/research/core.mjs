import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parseHTML } from 'linkedom';
import robotsParser from 'robots-parser';

const run = promisify(execFile);
const UA = 'IdrisResearch/1.0';
export const fail = (status, detail, extra={}) => ({status, detail, ...extra});
const timestamp = () => new Date().toISOString();
const delay = (ms, signal) => new Promise((resolve,reject) => {
  if(signal?.aborted) return reject(new Error('Cancelled'));
  const done=()=>{signal?.removeEventListener('abort',abort);resolve();};
  const timer=setTimeout(done,ms);
  const abort=()=>{clearTimeout(timer);reject(new Error('Cancelled'));};
  signal?.addEventListener('abort',abort,{once:true});
});
export function publicAddress(ip) {
  if(ip.includes(':')) return !/^(::|fc|fd|fe[89ab]|ff)/i.test(ip) && !ip.toLowerCase().startsWith('2001:db8:');
  const [a,b]=ip.split('.').map(Number);
  return !(a===0||a===10||a===127||a>=224||a===169&&b===254||a===172&&b>=16&&b<=31||a===192&&b===168||a===100&&b>=64&&b<=127||a===198&&(b===18||b===19));
}
export async function publicURL(value) {
  const u=new URL(value);
  if(!['http:','https:'].includes(u.protocol)||u.username||u.password) throw Error('Only public HTTP(S) URLs without credentials are supported');
  const host=u.hostname.replace(/^\[|\]$/g,'');
  const addresses=isIP(host)?[{address:host}]:await lookup(host,{all:true});
  if(!addresses.length||addresses.some(x=>!publicAddress(x.address))) throw Error('Private/local network URLs are not research sources');
  u.hash='';return u.href;
}
export function httpFailure(status) {
  return ({401:'login_required',403:'access_denied',404:'not_found',410:'gone',429:'rate_limited',400:'invalid_request',422:'invalid_request'})[status] || (status>=500?'site_error':'http_error');
}
export function retryTime(value, now=Date.now()) {
  const ms=/^\d+(\.\d+)?$/.test(value||'')?Number(value)*1000:Date.parse(value)-now;
  return Number.isFinite(ms)&&ms>=0?Math.max(ms,1000):60000;
}
export function htmlEvidence(html, url) {
  const {document}=parseHTML(html);
  const title=document.querySelector('title')?.textContent?.trim()||'';
  const jobs=[];
  for(const node of document.querySelectorAll('script[type="application/ld+json"]')) {
    try { const scan=v=>{if(Array.isArray(v))v.forEach(scan);else if(v&&typeof v==='object'){if([v['@type']].flat().includes('JobPosting'))jobs.push(v);if(v['@graph'])scan(v['@graph']);}};scan(JSON.parse(node.textContent)); } catch {}
  }
  const links=[...document.querySelectorAll('a[href]')].map(a=>{try{return {text:a.textContent.trim().slice(0,120),url:new URL(a.getAttribute('href'),url).href};}catch{return null;}}).filter(Boolean).filter(a=>/^https?:/.test(a.url));
  for(const node of document.querySelectorAll('script,style,svg,noscript'))node.remove();
  for(const node of document.querySelectorAll('p,div,li,br,h1,h2,h3,tr,section'))node.append('\n');
  const text=(document.body?.textContent||document.textContent||'').replace(/[ \t]+/g,' ').replace(/\n\s*\n/g,'\n\n').trim();
  const challenge=/just a moment|checking your browser|verify (?:that )?you are human|access denied|captcha/i.test(title+' '+text.slice(0,600));
  return {title,text,jobs,links:links.slice(0,160),challenge};
}
export function workdayURLs(value) {
  const u=new URL(value),host=u.hostname.match(/^([a-z0-9-]+)\.wd\d+\.myworkdayjobs\.com$/i);
  if(!host)throw Error('Not a supported Workday URL. Supply the actual employer-linked board or posting URL.');
  let p=u.pathname.split('/').filter(Boolean);
  if(p[0]==='wday'&&p[1]==='cxs')throw Error('Supply the public Workday board/posting URL, not a guessed API endpoint.');
  if(/^[a-z]{2}-[A-Z]{2}$/.test(p[0]||''))p.shift();
  if(!p[0])throw Error('The Workday board name is missing');
  const site=p.shift();
  if(p.length&&p[0]!=='job')throw Error('Unrecognized Workday path');
  const base=`${u.origin}/wday/cxs/${host[1]}/${site}`;
  return {list:base+'/jobs',detail:p[0]==='job'?base+'/'+p.join('/'):null};
}
export function workdayJob(data,url) {
  const j=data?.jobPostingInfo;
  if(!j?.title||typeof j.jobDescription!=='string'||!j.jobDescription.trim())return fail('invalid_response','Workday response lacks title or jobPostingInfo.jobDescription; no verified job details.',{url});
  const text=htmlEvidence('<html><body>'+j.jobDescription+'</body></html>',url).text;
  return {status:'ok',url,title:j.title,req_id:j.jobReqId,startDate:j.startDate,postedOn:j.postedOn,canApply:j.canApply??null,location:j.location,additionalLocations:j.additionalLocations||[],description:text,source:'official_workday',retrieved_at:timestamp(),evidence:'Direct source text, not an AI summary. Missing facts are unknown. canApply is reported separately from page availability.'};
}

export async function loadKey() {
  if(process.env.EXA_API_KEY?.trim())return process.env.EXA_API_KEY.trim();
  const path=new URL('./exa-key.dpapi',import.meta.url);
  try{await stat(path);}catch{return '';}
  const ps=`Add-Type -AssemblyName System.Security; $b=[IO.File]::ReadAllBytes('${fileURLToPath(path).replaceAll("'","''")}'); `+'[Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect($b,$null,[Security.Cryptography.DataProtectionScope]::LocalMachine))';
  try {const {stdout}=await run('powershell.exe',['-NoProfile','-NonInteractive','-Command',ps],{windowsHide:true,timeout:10000,maxBuffer:4096});return stdout.trim();}catch{throw Error('The encrypted Exa credential cannot be opened by this Windows account. Run setup-exa.ps1 under the OpenCode account.');}
}

export class Research {
  constructor({fetcher=fetch,validate=publicURL,key=loadKey,clock=Date.now,spacing=2000,allowRobots=true,browserFactory=null,settings=async()=>({search_provider:'browser',allow_exa:false})}={}) {
    Object.assign(this,{fetcher,validate,key,clock,spacing,allowRobots,browserFactory,settings});
    this.queue=Promise.resolve();this.browserQueue=Promise.resolve();this.cache=new Map();this.robots=new Map();this.blocked=new Map();this.hostWait=new Map();this.inflight=new Map();this.nextSearch=0;this.searchUntil=0;this.browserActive=false;this.exhaustedMonth=null;
    this.counts={search_requests:0,cache_hits:0,search_rate_limits:0,fetches:0,browser_reads:0};
  }
  trim(map,max=128){while(map.size>max)map.delete(map.keys().next().value);}
  async request(url,{signal,method='GET',body,headers={},raw=false}={}) {
    let target=await this.validate(url);
    const deadline=AbortSignal.timeout(30000),combined=signal?AbortSignal.any([signal,deadline]):deadline;
    for(let i=0;i<6;i++) {
      const r=await this.fetcher(target,{method,body,headers:{'User-Agent':UA,...headers},redirect:'manual',signal:combined});
      if([301,302,303,307,308].includes(r.status)&&r.headers.get('location')) {
        if(method!=='GET')throw Error('Unexpected redirect from API POST');
        await r.body?.cancel();target=await this.validate(new URL(r.headers.get('location'),target).href);continue;
      }
      let data='',size=0;
      const decoder=new TextDecoder();
      for await(const chunk of r.body||[]) {size+=chunk.length;if(size>2_000_000){await r.body?.cancel().catch(()=>{});throw Error('Response exceeds the 2 MB research limit');}data+=decoder.decode(chunk,{stream:true});}
      data+=decoder.decode();return {status:r.status,url:target,headers:r.headers,text:data};
    }
    throw Error('Too many redirects');
  }
  async search(args,signal) {
    const config=await this.settings();
    if(config.search_provider==='exa'&&config.allow_exa)return this.exaSearch(args,signal);
    const query=String(args.query||'').trim().replace(/\s+/g,' ');
    if(!query||query.length>2000)return fail('invalid_request','Use a search query of 1–2000 characters');
    const n=Math.max(1,Math.min(10,Number(args.numResults)||6)),id=JSON.stringify(['browser',query.toLowerCase(),n]);
    const saved=this.cache.get(id);
    if(saved&&saved.until>this.clock()){this.counts.cache_hits++;return {...saved.data,cached:true};}
    if(this.inflight.has(id)){this.counts.cache_hits++;return this.inflight.get(id);}
    const job=this.queue.catch(()=>{}).then(async()=>{
      if(signal?.aborted)return fail('cancelled','Search cancelled');
      await delay(Math.max(0,this.nextSearch-this.clock()),signal);this.nextSearch=this.clock()+this.spacing;
      const r=await this.browser('https://duckduckgo.com/?q='+encodeURIComponent(query),signal);
      if(r.status!=='ok')return {...r,status:r.status==='rate_limited'?'search_rate_limited':r.status,mode:'browser',detail:r.detail||'Browser search did not return readable results. Do not treat this as a failure of the site you look for.'};
      const seen=new Set(),results=[];
      for(const link of r.result_links?.length?r.result_links:r.links||[]) {
        let u;try{u=new URL(link.url);if(u.searchParams.has('uddg'))u=new URL(u.searchParams.get('uddg'));}catch{continue;}
        if(/(^|\.)(duckduckgo\.com|duck\.ai)$/.test(u.hostname)||!link.text||seen.has(u.href))continue;
        seen.add(u.href);results.push({title:link.text,url:u.href});
      }
      const result={status:results.length?'ok':'no_results',mode:'browser',retrieved_at:r.retrieved_at,cached:false,results:results.slice(0,n),search_page_text:r.text.slice(0,18000),evidence:'Browser search results are discovery leads, not verified current facts. Open each official URL.'};
      if(results.length){this.cache.set(id,{until:this.clock()+900000,data:result});this.trim(this.cache,64);}return result;
    }).catch(e=>fail(signal?.aborted?'cancelled':'search_unavailable',e.message));
    this.queue=job;
    // Fallback is chained after the browser queue resolves to avoid a queue deadlock.
    const completed=job.then(async result=>{
      if(config.allow_exa&&config.exa_fallback&&['search_rate_limited','rate_limited','search_unavailable','browser_error','unreadable','access_challenge','access_denied','login_required','robots_disallowed','robots_unavailable','no_results'].includes(result.status)){
        const fallback=await this.exaSearch(args,signal);return {...fallback,fallback_from:{provider:'browser',status:result.status}};
      }
      return result;
    });
    this.inflight.set(id,completed);try{return await completed;}finally{this.inflight.delete(id);}
  }
  async exaSearch(args,signal) {
    const query=String(args.query||'').trim().replace(/\s+/g,' ');
    if(!query||query.length>2000)return fail('invalid_request','Use a search query of 1–2000 characters');
    const n=Math.max(1,Math.min(10,Number(args.numResults)||6));
    const id=JSON.stringify(['exa',query.toLowerCase(),n]);
    const saved=this.cache.get(id);
    if(saved&&saved.until>this.clock()){this.counts.cache_hits++;return {...saved.data,cached:true};}
    if(this.inflight.has(id)){this.counts.cache_hits++;return this.inflight.get(id);}
    const job=this.queue.catch(()=>{}).then(async()=>{
      if(signal?.aborted)return fail('cancelled','Search cancelled');
      let secret;try{secret=await this.key();}catch(e){return fail('credential_error',e.message);}
      const mode=secret?'authenticated':'keyless';
      if(!secret)return fail('search_auth_missing','No Exa key is configured; automatic fallback is unavailable.');
      const month=new Date(this.clock()).toISOString().slice(0,7);
      if(this.exhaustedMonth===month)return fail('free_credits_exhausted','Exa credits/key budget exhausted for this month. No purchase or auto-recharge will be attempted.');
      // Adding a credential switches to an independent quota immediately.
      if(this.searchMode!==mode){this.searchMode=mode;this.searchUntil=0;}
      if(this.searchUntil>this.clock())return fail('search_rate_limited','Shared provider cooldown. Continue with known official URLs; do not retry through other workers.',{retry_at:new Date(this.searchUntil).toISOString(),mode});
      await delay(Math.max(0,this.nextSearch-this.clock()),signal);
      this.nextSearch=this.clock()+this.spacing;this.counts.search_requests++;
      const endpoint=secret?'https://api.exa.ai/search':'https://mcp.exa.ai/mcp';
      const body=secret?{query,numResults:n,type:'auto',contents:{text:{maxCharacters:6000}}}:{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'web_search_exa',arguments:{query,numResults:n,type:'auto',contextMaxCharacters:18000}}};
      const r=await this.request(endpoint,{signal,method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream',...(secret?{'x-api-key':secret}:{})},body:JSON.stringify(body)});
      if(r.status===402){this.exhaustedMonth=month;return fail('free_credits_exhausted','Exa returned HTTP 402: credits/key budget exhausted. Fallback is paused for this month; no purchase or auto-recharge will be attempted.');}
      if(r.status===429){this.counts.search_rate_limits++;this.searchUntil=this.clock()+retryTime(r.headers.get('retry-after'),this.clock());return fail('search_rate_limited','Exa quota/rate limit. This is not a block by the site. All workers share the cooldown.',{retry_at:new Date(this.searchUntil).toISOString(),mode});}
      if(r.status!==200)return fail(r.status===401||r.status===403?'search_auth_error':'search_unavailable','Exa returned HTTP '+r.status,{http_status:r.status,mode});
      let data;try {data=JSON.parse(r.text);}catch {const line=r.text.split('\n').filter(x=>x.startsWith('data:')).map(x=>{try{return JSON.parse(x.slice(5));}catch{return null;}}).find(x=>x?.result||x?.error);data=line;}
      if(!data||data.error||data.result?.isError){
        const detail=JSON.stringify(data||{});
        if(/rate.?limit|quota|429/i.test(detail)){this.searchUntil=this.clock()+60000;this.counts.search_rate_limits++;return fail('search_rate_limited','Provider reported a quota limit. Shared 60-second cooldown.',{mode});}
        return fail('search_unavailable','Exa returned an invalid/error response',{mode});
      }
      const results=secret?data.results:data.result?.content;
      if(!Array.isArray(results))return fail('invalid_response','Search response has no results',{mode});
      const result={status:'ok',mode,retrieved_at:timestamp(),cached:false,evidence:'Discovery leads only. Search text can be stale. Open the official source before quoting it.',results:secret?results.map(x=>({title:x.title,url:x.url,publishedDate:x.publishedDate,text:x.text?.slice(0,6000)})):results};
      this.cache.set(id,{until:this.clock()+15*60*1000,data:result});this.trim(this.cache,64);return result;
    }).catch(e=>fail(signal?.aborted?'cancelled':'search_unavailable',e.name==='TimeoutError'?'Search timed out':e.message));
    this.queue=job;this.inflight.set(id,job);
    try{return await job;}finally{this.inflight.delete(id);}
  }
  async permission(url,signal) {
    const target=await this.validate(url),u=new URL(target),blocked=this.blocked.get(target);
    if(blocked&&blocked.until>this.clock())return blocked.result;
    const until=this.hostWait.get(u.host)||0;
    if(until>this.clock())return fail('rate_limited','This website is in shared cooldown',{url:target,retry_at:new Date(until).toISOString()});
    if(!this.allowRobots)return null;
    let entry=this.robots.get(u.origin);
    if(!entry||entry.until<this.clock()){
      const r=await this.request(u.origin+'/robots.txt',{signal});
      if(r.status!==200&&r.status!==404){return fail('robots_unavailable','Cannot confirm robots policy: HTTP '+r.status,{url:target});}
      entry={until:this.clock()+3600000,parser:robotsParser(u.origin+'/robots.txt',r.status===200?r.text:'')};this.robots.set(u.origin,entry);this.trim(this.robots);
    }
    if(entry.parser.isAllowed(target,UA)===false)return fail('robots_disallowed','The site disallows this research URL. Do not switch tools or mirrors to bypass it.',{url:target});
    return null;
  }
  remember(r) {
    const result=fail(httpFailure(r.status),'Source returned HTTP '+r.status,{http_status:r.status,url:r.url,retrieved_at:timestamp()});
    if([401,403].includes(r.status)){this.blocked.set(r.url,{until:this.clock()+30*60000,result});this.trim(this.blocked);}
    if(r.status===429){const until=this.clock()+retryTime(r.headers.get('retry-after'),this.clock());this.hostWait.set(new URL(r.url).host,until);this.trim(this.hostWait);result.retry_at=new Date(until).toISOString();}
    return result;
  }
  async page(url,signal) {
    try {
      const denied=await this.permission(url,signal);if(denied)return denied;
      this.counts.fetches++;const r=await this.request(url,{signal});if(r.status!==200)return this.remember(r);
      if(r.url!==url){const denied=await this.permission(r.url,signal);if(denied)return denied;}
      const type=r.headers.get('content-type')||'';
      if(type.includes('json'))return {status:'ok',url:r.url,source:'direct_json',retrieved_at:timestamp(),text:r.text.slice(0,50000),truncated:r.text.length>50000};
      if(!type.includes('html'))return {status:'ok',url:r.url,source:'direct_text',retrieved_at:timestamp(),text:r.text.slice(0,50000),truncated:r.text.length>50000};
      const e=htmlEvidence(r.text,r.url);
      if(e.challenge){const result=fail('access_challenge','Human/login challenge. Do not retry with another tool.',{url:r.url});this.blocked.set(r.url,{until:this.clock()+1800000,result});this.trim(this.blocked);return result;}
      return {status:e.text.length<200&&!e.jobs.length?'browser_required':'ok',url:r.url,source:'direct_html',retrieved_at:timestamp(),title:e.title,text:e.text.slice(0,50000),truncated:e.text.length>50000,jobs:e.jobs,links:e.links,evidence:'Direct page text. That the page opens does not prove that its offer still stands; read it.'};
    }catch(e){return fail(signal?.aborted?'cancelled':'fetch_error',e.message,{url});}
  }
  async career(args,signal) {
    try {
      const url=await this.validate(args.url);
      if(!/\.myworkdayjobs\.com$/.test(new URL(url).hostname))return this.page(url,signal);
      const routes=workdayURLs(url),target=routes.detail||routes.list;
      for(const value of [url,target]){const denied=await this.permission(value,signal);if(denied)return denied;}
      const r=await this.request(target,{signal,...(!routes.detail?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({appliedFacets:{},limit:20,offset:Math.max(0,Math.min(1000,args.offset||0)),searchText:args.query||''})}:{})});
      if(r.status!==200)return this.remember(r);
      const d=JSON.parse(r.text);
      if(routes.detail)return workdayJob(d,url);
      if(!Array.isArray(d.jobPostings))return fail('invalid_response','No Workday jobPostings array',{url});
      const boardPath=new URL(url).pathname.split('/').filter(Boolean).filter(x=>!/^[a-z]{2}-[A-Z]{2}$/.test(x))[0];
      return {status:'ok',source:'official_workday',url,retrieved_at:timestamp(),total:d.total,offset:args.offset||0,jobs:d.jobPostings.map(j=>({...j,url:new URL('/'+boardPath+'/'+j.externalPath.replace(/^\//,''),new URL(url).origin).href})),evidence:'Board listings are leads. Open each exact posting URL to verify details.'};
    }catch(e){return fail('career_error',e.message,{url:args.url});}
  }
  async browser(url,signal) {
    const job=this.browserQueue.catch(()=>{}).then(async()=>{
      let browser;
      try {
        const denied=await this.permission(url,signal);if(denied)return denied;
        if(signal?.aborted)return fail('cancelled','Browser read cancelled');
        // Bun on Windows cannot reliably drive Chrome's debugging pipe.
        // A short-lived Node child owns its browser; stdin closure cancels it.
        if(process.versions.bun&&!this.browserFactory){
          this.browserActive=true;this.counts.browser_reads++;
          const result=await nodeBrowser(url,signal);
          if(['access_denied','login_required','access_challenge'].includes(result.status)){this.blocked.set(url,{until:this.clock()+1800000,result});this.trim(this.blocked);}
          if(result.status==='rate_limited'){this.hostWait.set(new URL(url).host,Date.parse(result.retry_at)||this.clock()+60000);this.trim(this.hostWait);}
          return result;
        }
        const factory=this.browserFactory||(async()=>{const {chromium}=await import('playwright-core');return chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true,timeout:20000});});
        browser=await factory();this.browserActive=true;this.counts.browser_reads++;signal?.throwIfAborted();
        const cancel=()=>{void browser.close();};signal?.addEventListener('abort',cancel,{once:true});
        try {
          const context=await browser.newContext({acceptDownloads:false,serviceWorkers:'block',userAgent:UA});
          await context.route('**/*',async route=>{try {await this.validate(route.request().url());if(['image','media','font'].includes(route.request().resourceType()))return route.abort();if(route.request().isNavigationRequest()){const denied=await this.permission(route.request().url(),signal);if(denied)return route.abort();}return route.continue();}catch{return route.abort();}});
          const page=await context.newPage();const response=await page.goto(url,{waitUntil:'domcontentloaded',timeout:25000});
          if(response&&response.status()>=400)return this.remember({status:response.status(),url:page.url(),headers:new Headers(await response.allHeaders())});
          await page.waitForLoadState('networkidle',{timeout:5000}).catch(()=>{});
          const e=htmlEvidence(await page.content(),page.url());
          // The rendered view must exclude hidden configuration/template text.
          e.text=(await page.locator('body').innerText({timeout:5000})).trim();
          e.links=await page.locator('a[href]').evaluateAll(nodes=>nodes.filter(a=>a.getClientRects().length).map(a=>({text:(a.innerText||a.getAttribute('aria-label')||'').trim().slice(0,180),url:a.href})).filter(a=>/^https?:/.test(a.url)).slice(0,200));
          const resultLinks=await page.locator('h2 a[href], h3 a[href]').evaluateAll(nodes=>nodes.filter(a=>a.getClientRects().length).map(a=>({text:(a.innerText||'').trim().slice(0,180),url:a.href})).filter(a=>/^https?:/.test(a.url)).slice(0,30));
          e.challenge ||= /bots use DuckDuckGo|complete the following challenge|select all squares/i.test(e.text.slice(0,1600));
          if(e.challenge){const result=fail('access_challenge','Browser encountered a login/human challenge; human action required.',{url:page.url()});this.blocked.set(url,{until:this.clock()+1800000,result});this.trim(this.blocked);return result;}
          return {status:e.text.length<200&&!e.jobs.length?'unreadable':'ok',source:'rendered_browser',url:page.url(),retrieved_at:timestamp(),title:e.title,text:e.text.slice(0,50000),truncated:e.text.length>50000,jobs:e.jobs,links:e.links,result_links:resultLinks,evidence:'Rendered page text, not an AI summary. No login or Apply action was performed.'};
        } finally {signal?.removeEventListener('abort',cancel);}
      }catch(e){return fail(signal?.aborted?'cancelled':'browser_error',e.message.split('\nCall log:')[0],{url});}
      finally {if(browser)await browser.close().catch(()=>{});this.browserActive=false;}
    });this.browserQueue=job;return job;
  }
  async status(){let authenticated=false,error;try{authenticated=!!await this.key();}catch(e){error=e.message;}return {version:1,...await this.settings(),authenticated,credential_error:error,cache_entries:this.cache.size,browser_active:this.browserActive,counts:this.counts,cooldown_until:this.searchUntil>this.clock()?new Date(this.searchUntil).toISOString():null};}
}

// The browser helper runs in a Node child (Bun cannot drive Chrome's debug pipe
// in-process). Resolve the Node binary instead of hardcoding it, because a
// fixed path breaks when that Node goes. Override with RESEARCH_BROWSER_NODE if
// node moves again; falls back to PATH 'node'.
function resolveNodeExe() {
  const candidates=[process.env.RESEARCH_BROWSER_NODE,'C:/Program Files/nodejs/node.exe'];
  for(const c of candidates){if(c&&existsSync(c))return c;}
  return 'node';
}
export function nodeBrowser(url,signal) {
  return new Promise(resolve=>{
    const child=spawn(resolveNodeExe(),[fileURLToPath(new URL('./browser-worker.mjs',import.meta.url))],{windowsHide:true,stdio:['pipe','pipe','pipe']});
    let output='',error='',finished=false;
    const abort=()=>{if(!child.stdin.destroyed)child.stdin.write('{"cancel":true}\n');};
    const finish=value=>{if(finished)return;finished=true;signal?.removeEventListener('abort',abort);resolve(value);};
    signal?.addEventListener('abort',abort,{once:true});
    child.stdin.on('error',()=>{});
    child.stdout.on('data',chunk=>{output+=chunk;if(output.length>2000000){abort();output='';error='Browser output exceeded 2 MB';}});
    child.stderr.on('data',chunk=>{error=(error+chunk).slice(-1000);});
    child.on('error',()=>finish(fail('browser_error','Could not launch the local Node browser helper',{url})));
    child.on('close',()=>{try{finish(JSON.parse(output));}catch{finish(fail(signal?.aborted?'cancelled':'browser_error',error||'Browser helper returned no valid result',{url}));}});
    child.stdin.write(JSON.stringify({url})+'\n');if(signal?.aborted)abort();
  });
}

// All project instances and delegated workers inside the OpenCode service share this broker.
const symbol=Symbol.for('idris.research.v1');
export const shared=globalThis[symbol] ||= new Research({settings:async()=>JSON.parse(await readFile(new URL('./settings.json',import.meta.url),'utf8'))});
