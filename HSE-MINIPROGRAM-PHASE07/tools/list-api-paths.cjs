const fs=require('fs'),path=require('path');
function walk(d,acc=[]){for(const n of fs.readdirSync(d)){if(n==='.git'||n==='node_modules')continue;const p=path.join(d,n);const s=fs.statSync(p);if(s.isDirectory())walk(p,acc);else if(/\.(ts|js)$/.test(n))acc.push(p);}return acc;}
const root=process.argv[2];const set=new Set();
for(const f of walk(root)){const t=fs.readFileSync(f,'utf8');for(const m of t.matchAll(/['"`](\/api\/mobile\/[A-Za-z0-9_\-\/]+)/g)){set.add(m[1]);}}
console.log([...set].sort().join('\n'));
