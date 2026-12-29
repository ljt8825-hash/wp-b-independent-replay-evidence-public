const fs=require('fs'),path=require('path');
const wt=process.argv[2];
const m=JSON.parse(fs.readFileSync(path.join(wt,'server/config/legacyToV1MigrationMatrix.json'),'utf8'));
const bad=[];
for(const e of m.routes){
  if(!e.legacyEvidence) continue;
  const [f,n]=e.legacyEvidence.split(':');
  const lines=fs.readFileSync(path.join(wt,f),'utf8').replace(/\r\n/g,'\n').split('\n');
  const line=lines[+n-1]||'';
  const ok=line.includes(`'${e.legacyPath}'`) || (e.v1Exists===true && line.includes(`'${e.v1Path}'`)) || line.includes(`'${e.legacyPath.replace('/api/mobile/','/api/mobile/v1/')}'`);
  if(!ok) bad.push(e.id+' '+e.legacyEvidence+' '+line.trim());
}
console.log(bad.length); console.log(bad.join('\n'));