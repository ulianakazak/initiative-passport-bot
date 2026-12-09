import {createInterface} from 'node:readline';
import {writeFile} from 'node:fs/promises';
import {newState,respond} from './Cloudflare/dialog.mjs';
import {buildDocx} from './Cloudflare/passport.mjs';
import {localAi} from './Capital_Group_telegram.mjs';
const state=newState(), ai=localAi(process.env);
console.log(ai ? 'Режим Workers AI' : 'Ручной режим. Для начала /start, затем /edit');
const lines=createInterface({input:process.stdin,crlfDelay:Infinity});
for await(const line of lines){
  if(line==='/exit') break;
  if(line==='/state'){console.dir(state,{depth:4});continue;}
  for(const reply of await respond(state,line,{ai,location:'local'})){
    if(reply.document){const file='passport-'+Date.now()+'.docx';await writeFile(file,buildDocx(reply.document.text));console.log(file);}
    else {console.log(reply.text); if(reply.keys)console.log(reply.keys.flat().join(' | '));}
  }
}
