// SPDX-License-Identifier: AGPL-3.0-or-later
import { tool } from '@opencode-ai/plugin';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
// From ~/.config/opencode/plugins to ~/llm-control/research.
import { shared } from '../../../llm-control/research/core.mjs';

// A tool result above OpenCode's inline limit is spilled as ONE JSON line, and grep
// then dies with "Ripgrep JSON record exceeded 65536 bytes". So an oversized result comes back as a
// bounded preview plus a plain, line-wrapped copy that grep and read handle normally.
const HOME=homedir().replaceAll('\\','/');
const SPILL=`${HOME}/.local/share/opencode/research-fetch`;
const INLINE_LIMIT=14000;
const wrapText=(text,width=900)=>{const lines=[];for(const line of String(text??'').split(/\r?\n/)){if(line.length<=width){lines.push(line);continue;}let rest=line;while(rest.length>width){const cut=rest.lastIndexOf(' ',width);const at=cut>width*0.5?cut:width;lines.push(rest.slice(0,at));rest=rest.slice(at).replace(/^ +/,'');}if(rest)lines.push(rest);}return lines;};
export default async function ResearchTools() {
  const wrap=fn=>async(args,context)=>{
    const result=await fn(args,context.abort);
    context.metadata({title:`Research: ${result.status||'status'}`,metadata:{status:result.status,source:result.source,mode:result.mode}});
    const json=JSON.stringify(result);
    if(json.length<=INLINE_LIMIT)return json;
    const url=String(result.url||args.url||'').replace(/[^\w.-]+/g,'_').replace(/[. ]+$/,'').slice(-90)||'result';
    const links=Array.isArray(result.links)?result.links:[];
    const jobs=Array.isArray(result.jobs)?result.jobs:[];
    const body=[
      `URL: ${result.url||args.url||''}`,
      `status: ${result.status||''}  source: ${result.source||''}  mode: ${result.mode||''}  retrieved: ${result.retrieved_at||result.timestamp||''}`,
      '',`LINKS (${links.length})`,...wrapText(links.map(l=>`${String(l?.text||'').replace(/\s+/g,' ')} :: ${l?.url||''}`).join('\n')),
      '',`JOB POSTINGS (${jobs.length})`,...wrapText(JSON.stringify(jobs,null,1)),
      '',`PAGE TEXT`,...wrapText(result.text),
    ].join('\n');
    const file=`${SPILL}/${new Date().toISOString().replace(/[:.]/g,'-')}-${url}`;
    try{
      await mkdir(SPILL,{recursive:true});
      await writeFile(file,body.slice(0,4000000),'utf8');
      return JSON.stringify({...result,text:String(result.text||'').slice(0,5000),links:links.slice(0,30),jobs:jobs.slice(0,4),
        full_copy:file,chars:json.length,
        note:`The result was ${json.length} characters, too large to return inline. The complete text, links and postings are in ${file} as plain line-wrapped text: grep it for a pattern or read it with an offset. Do not re-fetch the URL hoping for the rest - nothing more is coming inline.`});
    }catch(error){
      return JSON.stringify({...result,text:String(result.text||'').slice(0,12000),links:links.slice(0,30),jobs:jobs.slice(0,4),
        note:`Large result and the plain-copy write failed (${String(error).slice(0,160)}); this preview is truncated.`});
    }
  };
  return {
    'tool.definition':async(input,output)=>{
      if(input.toolID==='websearch')output.description='Deprecated: use research_search instead.';
      if(input.toolID==='webfetch')output.description='Deprecated: use research_fetch, research_browser or career_jobs instead.';
    },
    'experimental.chat.system.transform':async(_,output)=>{
      output.system.push(await readFile(`${HOME}/llm-control/research/guidance.txt`,'utf8'));
    },
    // Use distinct tool IDs so availability does not depend on native-provider flags.
    // Block old history's calls before they can consume the uncoordinated quota.
    'tool.execute.before':async(input)=>{
      if(input.tool==='websearch')throw Error('Use research_search instead. It uses the configured provider, shared queue and cache.');
      if(input.tool==='webfetch')throw Error('Use research_fetch for known URLs, career_jobs for Workday, or research_browser for JavaScript pages. These return explicit evidence/access status.');
    },
    tool:{
      research_search:tool({description:'Search the web. Asks Keenable, then Mwmbl, then Exa: the first one with results answers. Queue and cache are shared across workers. Never put anything private into a query (names, addresses, e-mail, keys, file paths, project names): the sources store it. Results are leads and can be stale, so open the page before you quote it. Nothing is ever bought.',args:{query:tool.schema.string(),numResults:tool.schema.number().int().min(1).max(10).optional()},execute:wrap((a,s)=>shared.search(a,s))}),
      research_fetch:tool({description:'Read a known public URL directly, without AI paraphrasing. Returns text, links, JSON-LD job postings, timestamp and exact access/error category. Obeys robots and shares access-block/cooldown memory.',args:{url:tool.schema.string()},execute:wrap((a,s)=>shared.page(a.url,s))}),
      research_browser:tool({description:'Read a JavaScript-rendered public page in an invisible on-demand browser. Starts and closes its own browser for each request; no external debug port needed. Use for JS shells, not to bypass 401/403/robots/challenges. Returns rendered text and links; cannot log in, click Apply or submit forms.',args:{url:tool.schema.string()},execute:wrap((a,s)=>shared.browser(a.url,s))}),
      career_jobs:tool({description:'Read an actual employer-linked Workday board or posting URL. Board: optional query/offset; detail: exact posting URL. Uses correct tenant, POST pagination, jobDescription and canApply. Other sites return direct HTML/JSON evidence and links for portal discovery. Never guess board tokens or location slugs.',args:{url:tool.schema.string(),query:tool.schema.string().optional(),offset:tool.schema.number().int().min(0).max(1000).optional()},execute:wrap((a,s)=>shared.career(a,s))}),
      research_status:tool({description:'Check research credential readiness, shared cooldown, cache and request counters. Never returns secrets.',args:{},execute:wrap(()=>shared.status())}),
    }
  };
}
