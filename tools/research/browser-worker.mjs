import {createInterface} from 'node:readline';
import {Research} from './core.mjs';
const abort=new AbortController();
const lines=createInterface({input:process.stdin});
let started=false,finished=false;
const timer=setTimeout(()=>abort.abort(),50000);
lines.on('close',()=>{if(!finished)abort.abort();});
lines.on('line',async line=>{
  let request;try{request=JSON.parse(line);}catch{return;}
  if(request.cancel){abort.abort();return;}
  if(started)return;started=true;
  const research=new Research();
  try {const result=await research.browser(request.url,abort.signal);process.stdout.write(JSON.stringify(result));}
  catch {process.stdout.write(JSON.stringify({status:'browser_error',detail:'Browser helper failed'}));}
  finally {finished=true;clearTimeout(timer);lines.close();process.stdin.destroy();}
});
