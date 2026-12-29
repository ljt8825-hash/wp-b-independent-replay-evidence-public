'use strict';
const fs=require('fs');
const file=process.argv[2], out=process.argv[3];
if(!file) { console.error('usage: node audit-readonly-sql.cjs <sql> <json-out>'); process.exit(2); }
const raw=fs.readFileSync(file,'utf8');
function stripSql(s){
  let r='', i=0;
  while(i<s.length){
    if(s[i]==='-'&&s[i+1]==='-'){ while(i<s.length&&s[i]!=='\n')i++; continue; }
    if(s[i]==='/'&&s[i+1]==='*'){ i+=2; while(i<s.length&&!(s[i]==='*'&&s[i+1]==='/'))i++; i+=2; continue; }
    if(s[i]==="'"){ r+="'"; i++; while(i<s.length){ if(s[i]==="'"){ if(s[i+1]==="'"){i+=2;continue;} r+="'"; i++; break; } i++; } continue; }
    if(s[i]==='"'){ r+='"'; i++; while(i<s.length){ if(s[i]==='"'){ if(s[i+1]==='"'){i+=2;continue;} r+='"'; i++; break; } r+=s[i++]; } continue; }
    r+=s[i++];
  }
  return r;
}
const lines=raw.split(/\r?\n/);
const meta=[], metaForbidden=[];
lines.forEach((l,idx)=>{ const t=l.trim(); if(t.startsWith('\\')){ meta.push({line:idx+1,text:t}); if(/^\\(!|copy|i|ir|o|w|g|gexec)/i.test(t)) metaForbidden.push({line:idx+1,text:t}); }});
const code=stripSql(raw).split(/\r?\n/).filter(l=>!l.trim().startsWith('\\')).join('\n');
const stmts=code.split(';').map(s=>s.trim()).filter(Boolean);
const allowedFirst=/^(SELECT|WITH|SET|BEGIN|ROLLBACK)$/i;
const forbidden=/\b(INSERT|UPDATE|DELETE|MERGE|COPY|CREATE|ALTER|DROP|TRUNCATE|GRANT|REVOKE|CALL|DO|LOCK|VACUUM|ANALYZE|REFRESH|REINDEX|CLUSTER|COMMENT|LISTEN|NOTIFY|LOAD|CHECKPOINT|DISCARD|SET\s+ROLE|SET\s+SESSION\s+AUTHORIZATION|SELECT\s+.*\bINTO\b|pg_advisory_lock|pg_advisory_xact_lock|set_config|dblink|lo_import|lo_export|pg_write_file|pg_read_file|pg_ls_dir)\b/i;
const findings=[];
const summary=[];
stmts.forEach((s,idx)=>{ const first=(s.match(/^[A-Za-z_]+/)||[''])[0].toUpperCase(); const bad=forbidden.test(s); if(!allowedFirst.test(first)||bad) findings.push({index:idx+1,first,excerpt:s.slice(0,160)}); summary.push({index:idx+1,first,bad}); });
const transactionProtected=/^\s*SET\s+default_transaction_read_only\s*=\s*on\s*;/mi.test(code)&&/^\s*BEGIN\s+TRANSACTION\s+READ\s+ONLY\s*;/mi.test(code)&&/^\s*ROLLBACK\s*;/mi.test(code);
const onErrorStop=/\\set\s+ON_ERROR_STOP\s+on/i.test(raw);
const timeouts={statement_timeout:/SET\s+statement_timeout\s*=\s*'[^']+'/i.test(raw),lock_timeout:/SET\s+lock_timeout\s*=\s*'[^']+'/i.test(raw),idle_in_transaction_session_timeout:/SET\s+idle_in_transaction_session_timeout\s*=\s*'[^']+'/i.test(raw)};
const result={file,auditedAt:new Date().toISOString(),statementCount:stmts.length,statementFirstKeywords:summary.reduce((a,x)=>{a[x.first]=(a[x.first]||0)+1;return a;},{}),psqlMetaCommands:meta.map(m=>m.text),psqlMetaCommandsForbidden:metaForbidden,findings,transactionProtected,onErrorStop,timeouts,strictlyReadOnly:findings.length===0&&metaForbidden.length===0&&transactionProtected&&onErrorStop&&Object.values(timeouts).every(Boolean)};
fs.writeFileSync(out,JSON.stringify(result,null,2));
console.log(JSON.stringify({strictlyReadOnly:result.strictlyReadOnly,statements:result.statementCount,findings:findings.length,metaForbidden:metaForbidden.length,transactionProtected,onErrorStop,timeouts}));
process.exit(result.strictlyReadOnly?0:1);
