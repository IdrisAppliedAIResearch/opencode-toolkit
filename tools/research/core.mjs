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
const UA = 'LocalResearchTool/1.1';      // says that a program asks, and nothing about whose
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
// The text of a page. Code keeps its lines and indentation, a table row is one line, and menus and footers are left out.
// Extractors that keep only the main article were tried on 2026-12-30: they lost prices, versions and answers.
export function pageText(document) {
  for(const node of document.querySelectorAll('script,style,svg,noscript,template'))node.remove();
  const whole=(document.body?.textContent||'').length;
  const menus=[...document.querySelectorAll('nav,footer,[role=navigation],[role=contentinfo]')].filter(n=>!n.querySelector('main,article,h1')&&!n.closest('article'));
  if(menus.reduce((sum,n)=>sum+n.textContent.length,0)<whole*0.7)for(const n of menus)n.remove();      // some sites wrap everything in one
  const code=[];
  for(const n of document.querySelectorAll('pre')){code.push(n.textContent.replace(/\s+$/,''));n.textContent=`\n\uE000${code.length-1}\uE000\n`;}
  for(const n of document.querySelectorAll('tr')){
    const cells=[...n.children].filter(c=>/^T[DH]$/.test(c.tagName));
    if(cells.length>1&&!n.querySelector('table')&&!/\uE000/.test(n.textContent))n.textContent='\n'+cells.map(c=>c.textContent.replace(/\s+/g,' ').trim()).join(' | ')+'\n';
  }
  for(const n of document.querySelectorAll('p,div,li,br,h1,h2,h3,h4,dt,dd,tr,section'))n.append('\n');
  return (document.body?.textContent||document.textContent||'').replace(/[ \t\u00a0]+/g,' ').replace(/\n\s*\n/g,'\n\n').trim().replace(/\uE000(\d+)\uE000/g,(_,i)=>'\n```\n'+code[i]+'\n```\n');
}

export function htmlEvidence(html, url) {
  const {document}=parseHTML(html);
  const title=document.querySelector('title')?.textContent?.trim()||'';
  const jobs=[];
  for(const node of document.querySelectorAll('script[type="application/ld+json"]')) {
    try { const scan=v=>{if(Array.isArray(v))v.forEach(scan);else if(v&&typeof v==='object'){if([v['@type']].flat().includes('JobPosting'))jobs.push(v);if(v['@graph'])scan(v['@graph']);}};scan(JSON.parse(node.textContent)); } catch {}
  }
  const links=[...document.querySelectorAll('a[href]')].map(a=>{try{return {text:a.textContent.trim().slice(0,120),url:new URL(a.getAttribute('href'),url).href};}catch{return null;}}).filter(Boolean).filter(a=>/^https?:/.test(a.url));
  const text=pageText(document);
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

// The search sources, each a method of Research, and what the agents read about them.
const SOURCES={keenable:'Keenable',mwmbl:'Mwmbl',exa:'Exa'};
function leads(list,shape,n) {
  if(!Array.isArray(list))return fail('invalid_response','the answer has no results');
  const seen=new Set(),results=[];
  for(const one of list.map(shape)){
    if(!/^https?:\/\//.test(one.url||'')||seen.has(one.url))continue;
    seen.add(one.url);results.push({title:String(one.title||one.url).slice(0,300),url:one.url,...(one.publishedDate?{publishedDate:one.publishedDate}:{}),...(one.text?{text:String(one.text).slice(0,6000)}:{})});
  }
  return results.length?{status:'ok',results:results.slice(0,n)}:fail('no_results','nothing found');
}
export class Research {
  constructor({fetcher=fetch,validate=publicURL,key=loadKey,clock=Date.now,spacing=2000,allowRobots=true,browserFactory=null,settings=async()=>({allow_exa:false})}={}) {
    Object.assign(this,{fetcher,validate,key,clock,spacing,allowRobots,browserFactory,settings});
    this.queue=Promise.resolve();this.browserQueue=Promise.resolve();this.cache=new Map();this.robots=new Map();this.blocked=new Map();this.hostWait=new Map();this.inflight=new Map();this.nextSearch=0;this.pauses=new Map();this.browserActive=false;this.exhaustedMonth=null;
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
  // Asks the sources of settings.json ("search_order") one after the other. The first one with results answers; the
  // others are its reserve. Every source here lets programs ask. DuckDuckGo turned ours away on 2026-12-30.
  async search(args,signal) {
    const query=String(args.query||'').trim().replace(/\s+/g,' ');
    if(!query||query.length>2000)return fail('invalid_request','Use a search query of 1–2000 characters');
    const n=Math.max(1,Math.min(10,Number(args.numResults)||6)),id=JSON.stringify([query.toLowerCase(),n]);
    const saved=this.cache.get(id);
    if(saved&&saved.until>this.clock()){this.counts.cache_hits++;return {...saved.data,cached:true};}
    if(this.inflight.has(id)){this.counts.cache_hits++;return this.inflight.get(id);}
    const job=this.queue.catch(()=>{}).then(async()=>{
      const config=await this.settings(),tried=[];
      const sources=(config.search_order||Object.keys(SOURCES)).filter(name=>SOURCES[name]&&(name!=='exa'||config.allow_exa));
      for(const name of sources){
        if(signal?.aborted)return fail('cancelled','Search cancelled');
        const until=this.pauses.get(name)||0;
        let result;
        if(until>this.clock())result=fail('search_rate_limited',SOURCES[name]+' asked for a pause',{retry_at:new Date(until).toISOString()});
        else try{
          await delay(Math.max(0,this.nextSearch-this.clock()),signal);this.nextSearch=this.clock()+this.spacing;this.counts.search_requests++;
          result=await this[name](query,n,signal);
        }catch(e){if(signal?.aborted)return fail('cancelled','Search cancelled');result=fail('search_unavailable',e.name==='TimeoutError'?'Search timed out':e.message);}
        if(result.status==='ok'){
          const answer={status:'ok',mode:name,retrieved_at:timestamp(),cached:false,results:result.results,...(tried.length?{tried}:{}),
            evidence:(tried.length?SOURCES[name]+' answered in place of '+SOURCES[tried[0].source]+(name==='mwmbl'?'; it is a small index and misses much. ':'. '):'')+'Search results are leads and can be stale. Open the page itself before you quote it.'};
          this.cache.set(id,{until:this.clock()+900000,data:answer});this.trim(this.cache,64);return answer;
        }
        tried.push({source:name,...result});
      }
      if(!tried.length)return fail('search_unavailable','No search source is switched on in settings.json');
      const failed=tried.filter(t=>t.status!=='no_results'),back=failed.map(t=>t.retry_at).filter(Boolean).sort()[0];
      if(failed.length<tried.length)return fail('no_results','Nothing found'+(failed.length?', but not every source answered':'')+'. Try other words.',{tried});
      return fail(failed.length===1?failed[0].status:back?'search_rate_limited':'search_unavailable',failed.map(t=>SOURCES[t.source]+': '+t.detail).join(' | ')+'. This is about the search, not about any website. Go on with addresses you know.',{tried,...(back?{retry_at:back}:{})});
    });
    this.queue=job;this.inflight.set(id,job);
    try{return await job;}finally{this.inflight.delete(id);}
  }
  // Too many requests, or no credits left: the source is left alone until then, by every agent.
  pause(name,ms,status,detail){this.counts.search_rate_limits++;const until=this.clock()+ms;this.pauses.set(name,until);return fail(status,detail,{retry_at:new Date(until).toISOString()});}
  // https://docs.keenable.ai: open to agents without an account, limited per connection. It stores what is asked.
  async keenable(query,n,signal) {
    const r=await this.request('https://api.keenable.ai/v1/search/public',{signal,method:'POST',headers:{'Content-Type':'application/json','X-Keenable-Title':'local-research-tool'},body:JSON.stringify({query,mode:'pro',max_results:n})});
    if(r.status===429)return this.pause('keenable',retryTime(r.headers.get('retry-after'),this.clock()),'search_rate_limited','too many searches from this connection for now');
    if(r.status===402)return this.pause('keenable',86400000,'free_credits_exhausted','its free searches are used up; asked again in a day, and nothing is ever bought');
    if(r.status!==200)return fail('search_unavailable','HTTP '+r.status);
    return leads(JSON.parse(r.text).results,x=>({title:x.title,url:x.url,publishedDate:x.published_at,text:x.snippet}),n);
  }
  // https://github.com/mwmbl/mwmbl: a non-profit, open source index. Small, but independent of any company.
  async mwmbl(query,n,signal) {
    const r=await this.request('https://api.mwmbl.org/api/v1/search/?'+new URLSearchParams({s:query}),{signal,headers:{Accept:'application/json'}});
    if(r.status===429)return this.pause('mwmbl',retryTime(r.headers.get('retry-after'),this.clock()),'search_rate_limited','too many searches from this connection for now');
    if(r.status!==200)return fail('search_unavailable','HTTP '+r.status);
    const plain=parts=>(Array.isArray(parts)?parts:[]).map(part=>part.value).join('');
    return leads(JSON.parse(r.text),x=>({title:plain(x.title),url:x.url,text:plain(x.extract)}),n);
  }
  // https://exa.ai, with a key of your own. When its credits are used up, it rests until the next month.
  async exa(query,n,signal) {
    const month=new Date(this.clock()).toISOString().slice(0,7);
    if(this.exhaustedMonth===month)return fail('free_credits_exhausted','its credits are used up for this month; nothing is ever bought');
    const secret=await this.key();
    if(!secret)return fail('search_auth_missing','no key is stored');
    const r=await this.request('https://api.exa.ai/search',{signal,method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json','x-api-key':secret},body:JSON.stringify({query,numResults:n,type:'auto',contents:{text:{maxCharacters:6000}}})});
    if(r.status===402){this.exhaustedMonth=month;return fail('free_credits_exhausted','its credits are used up for this month; nothing is ever bought');}
    if(r.status===429)return this.pause('exa',retryTime(r.headers.get('retry-after'),this.clock()),'search_rate_limited','too many searches for now');
    if(r.status!==200)return fail(r.status===401||r.status===403?'search_auth_error':'search_unavailable','HTTP '+r.status,{http_status:r.status});
    return leads(JSON.parse(r.text).results,x=>({title:x.title,url:x.url,publishedDate:x.publishedDate,text:x.text}),n);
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
  async status(){let authenticated=false,error;try{authenticated=!!await this.key();}catch(e){error=e.message;}return {version:2,...await this.settings(),authenticated,credential_error:error,cache_entries:this.cache.size,browser_active:this.browserActive,counts:this.counts,sources_paused:Object.fromEntries([...this.pauses].filter(([,until])=>until>this.clock()).map(([name,until])=>[name,new Date(until).toISOString()])),exa_used_up_for:this.exhaustedMonth};}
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
