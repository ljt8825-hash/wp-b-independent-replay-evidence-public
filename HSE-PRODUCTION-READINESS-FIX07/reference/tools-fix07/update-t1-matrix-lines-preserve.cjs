const fs = require('fs');
const path = require('path');
const wt = process.argv[2];
const mf = path.join(wt, 'server/config/legacyToV1MigrationMatrix.json');
const workerRel = 'grid-mobile-cloudflare/worker/index.js';
let text = fs.readFileSync(mf, 'utf8');
const m = JSON.parse(text);
const workerLines = fs.readFileSync(path.join(wt, workerRel), 'utf8').replace(/\r\n/g, '\n').split('\n');
let updated = 0;
for (const e of m.routes) {
  if (!e.legacyEvidence) continue;
  const [f, n] = e.legacyEvidence.split(':');
  if (f !== workerRel) continue;
  const lines = [];
  for (let i = 0; i < workerLines.length; i++) {
    if (workerLines[i].includes(`p === '${e.legacyPath}'`)) lines.push(i + 1);
  }
  if (lines.length !== 1) { console.error('UNRESOLVED', e.id, e.legacyPath, lines); process.exit(1); }
  const newEv = `${workerRel}:${lines[0]}`;
  if (newEv !== e.legacyEvidence) {
    const oldNeedle = `"legacyEvidence": "${e.legacyEvidence}"`;
    const newNeedle = `"legacyEvidence": "${newEv}"`;
    if (!text.includes(oldNeedle)) { console.error('NEEDLE MISSING', oldNeedle); process.exit(1); }
    text = text.replace(oldNeedle, newNeedle);
    updated++;
  }
}
fs.writeFileSync(mf, text, 'utf8');
console.log(JSON.stringify({ updated }));