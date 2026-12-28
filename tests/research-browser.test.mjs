import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {homedir} from 'node:os';
import {pathToFileURL} from 'node:url';

const {Research}=await import(pathToFileURL(homedir()).href+'/llm-control/research/core.mjs');

test('real headless Chrome renders JS, serializes readers, closes after success and cancellation',async()=>{
 const server=createServer((req,res)=>{
   res.writeHead(200,{'content-type':'text/html'});
   const content='<h1>Baker</h1><p>Bread + two cakes. '+'Source text. '.repeat(30)+'</p><a href="/apply">Apply</a>';
   res.end('<html><head><title>Fixture page</title></head><body><main id="job"></main><script>setTimeout(()=>{document.getElementById("job").innerHTML='+JSON.stringify(content)+'},50)</script></body></html>');
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const url='http://127.0.0.1:'+server.address().port;
 const r=new Research({validate:async u=>u,allowRobots:false,key:async()=>''});
 try {
   const results=await Promise.all([r.browser(url),r.browser(url)]);
   assert.ok(results.every(x=>x.status==='ok'),JSON.stringify(results));
   assert.ok(results.every(x=>x.text.includes('Bread + two cakes')));assert.equal(r.browserActive,false);
   const stopped=await r.browser(url,AbortSignal.abort());assert.equal(stopped.status,'cancelled');assert.equal(r.browserActive,false);
 }finally{await new Promise(resolve=>server.close(resolve));}
});
