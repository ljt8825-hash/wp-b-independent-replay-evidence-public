const fs=require('fs'),path=require('path');
const wt=process.argv[2];
const mf=path.join(wt,'server/config/legacyToV1MigrationMatrix.json');
const m=JSON.parse(fs.readFileSync(mf,'utf8'));
const workerRel='grid-mobile-cloudflare/worker/index.js';
const workerLines=fs.readFileSync(path.join(wt,workerRel),'utf8').replace(/\r\n/g,'\n').split('\n');
let updated=0,unresolved=[];
for(const e of m.routes){
  if(!e.legacyEvidence) continue;
  const [f,n]=e.legacyEvidence.split(':');
  if(f!==workerRel) continue;
  const idx=workerLines.findIndex(l=>l.includes(`p === '${e.legacyPath}'`));
  if(idx<0){ unresolved.push(e.id); continue; }
  const newEv=`${workerRel}:${idx+1}`;
  if(newEv!==e.legacyEvidence){ e.legacyEvidence=newEv; updated++; }
}
fs.writeFileSync(mf,JSON.stringify(m,null,2),'utf8');
console.log(JSON.stringify({updated,unresolved}));
