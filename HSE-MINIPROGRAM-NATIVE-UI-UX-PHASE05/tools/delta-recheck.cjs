// FIX01-RECHECK 增量更新：上报修订后的报告/ZIP/清单，回读 5 个变化文件，更新 REMOTE_VERIFY.json 并追加提交自回读
const fs = require('fs'); const path = require('path'); const crypto = require('crypto'); const { spawnSync } = require('child_process')
const ev = process.argv[2]; const dir = 'HSE-MINIPROGRAM-NATIVE-UI-UX-FIX01-RECHECK'; const repo = 'ljt8825-hash/wp-b-independent-replay-evidence-public'
const work = path.join(__dirname, 'upload'); const tmpDir = path.join(work, 'recheck-tmp'); fs.mkdirSync(tmpDir, { recursive: true })
function gh(args, inputObj) { const a = ['api'].concat(args); let input; if (inputObj) { input = path.join(work, '_gh_input.json'); fs.writeFileSync(input, JSON.stringify(inputObj)); a.push('--input', input) } const r = spawnSync('gh', a, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }); if (r.status !== 0) throw new Error('gh api failed: ' + args.join(' ') + '\n' + r.stderr + r.stdout); return r.stdout }
function ghJson(args, inputObj) { return JSON.parse(gh(args, inputObj)) }
function sha(b) { return crypto.createHash('sha256').update(b).digest('hex') }
function walk(d, root = d, acc = []) { for (const n of fs.readdirSync(d)) { const p = path.join(d, n); if (fs.statSync(p).isDirectory()) walk(p, root, acc); else acc.push(path.relative(root, p).replace(/\\/g, '/')) } return acc }
function curlGet(url, outFile) { const r = spawnSync('curl.exe', ['-sS', '-L', '--retry', '2', '--retry-delay', '2', '--max-time', '180', '-o', outFile, '-w', '%{http_code}', url], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }); return { code: (r.stdout || '').trim(), status: r.status, err: (r.stderr || '').trim() } }
async function main() {
  const baseMain = '9cfa415e5b76b3a6bdedb809bc3c92f3458ee2b7'
  const ref = ghJson([`repos/${repo}/git/ref/heads/main`]); if (ref.object.sha !== baseMain) throw new Error('main moved: ' + ref.object.sha)
  const baseCommit = ghJson([`repos/${repo}/git/commits/${baseMain}`]); const baseTree = baseCommit.tree.sha
  const verify = JSON.parse(fs.readFileSync(path.join(ev, 'REMOTE_VERIFY.json'), 'utf8'))
  const localRels = walk(ev).filter(r => r !== 'REMOTE_VERIFY.json').sort()
  const local = {}; for (const rel of localRels) { const b = fs.readFileSync(path.join(ev, rel)); local[`${dir}/${rel}`] = { rel, size: b.length, sha: sha(b) } }
  const changed = []
  for (const f of verify.files) { const l = local[f.path]; if (!l) throw new Error('missing local ' + f.path); if (l.size !== f.local_size || l.sha !== f.local_sha256) changed.push(l.rel) }
  for (const p of Object.keys(local)) { if (!verify.files.find(f => f.path === p)) throw new Error('new local file not in verify: ' + p) }
  console.log('changed=' + changed.length + ' ' + changed.join(', '))
  const treeEntries = []
  for (const rel of changed) { const b = fs.readFileSync(path.join(ev, rel)); const blob = ghJson([`repos/${repo}/git/blobs`], { content: b.toString('base64'), encoding: 'base64' }); treeEntries.push({ path: `${dir}/${rel}`, mode: '100644', type: 'blob', sha: blob.sha }) }
  const tree = ghJson([`repos/${repo}/git/trees`], { base_tree: baseTree, tree: treeEntries }); console.log('delta tree=' + tree.sha)
  const c2 = ghJson([`repos/${repo}/git/commits`], { message: dir + ': fix review report reference to REMOTE_VERIFY.json; rebuild SOURCE/full ZIP, SHA256SUMS, FILE_SIZES', tree: tree.sha, parents: [baseMain] }); console.log('delta commit=' + c2.sha)
  const upd = ghJson(['-X', 'PATCH', `repos/${repo}/git/refs/heads/main`], { sha: c2.sha, force: false }); console.log('ref main -> ' + upd.object.sha)
  // readback 5 changed files at c2
  const results = []
  for (const rel of changed) {
    const l = local[`${dir}/${rel}`]; const url = `https://raw.githubusercontent.com/${repo}/${c2.sha}/${dir}/${rel.split('/').map(encodeURIComponent).join('/')}`; let ok = false, last = ''
    for (let attempt = 1; attempt <= 5 && !ok; attempt++) {
      const tmp = path.join(tmpDir, 'delta_' + crypto.createHash('md5').update(rel).digest('hex')); try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp) } catch {}
      const r = curlGet(url, tmp)
      if (r.code === '200' && fs.existsSync(tmp)) { const rb = fs.readFileSync(tmp); const rh = sha(rb); if (rb.length === l.size && rh === l.sha) { ok = true; results.push({ rel, size: rb.length, sha: rh }) } else last = `mismatch local=${l.size}/${l.sha} remote=${rb.length}/${rh}` } else last = `http=${r.code} err=${r.err}`
      if (!ok) spawnSync('ping', ['-n', '3', '127.0.0.1'])
    }
    console.log('delta readback ' + (ok ? 'OK ' : 'FAIL ') + rel + (ok ? '' : ' :: ' + last)); if (!ok) throw new Error('delta readback failed: ' + rel)
  }
  // update verify entries
  const changedSet = new Set(changed)
  for (const f of verify.files) { const rel = f.path.slice(dir.length + 1); const l = local[f.path]; f.local_size = l.size; f.local_sha256 = l.sha
    if (changedSet.has(rel)) { f.remote_size = l.size; f.remote_sha256 = l.sha; f.match = true; f.readback_commit = c2.sha; f.readback_stage = 'delta' } else { f.readback_commit = verify.content_commit; f.readback_stage = 'initial' } }
  verify.delta_base_commit = verify.content_commit; verify.delta_update_commit = c2.sha; verify.content_commit = c2.sha; verify.content_tree = tree.sha; verify.parent_commit = baseMain; verify.delta_updated_files = changed
  verify.verification_notes = 'All 54 files (52 files listed in SHA256SUMS.txt plus SHA256SUMS.txt and FILE_SIZES.txt) were read back anonymously via curl.exe at content commit ' + verify.delta_base_commit + ' (54/54 match). A documentation-only delta (review report fixed to remove a reference to a non-existent summary file; SOURCE/full ZIP, SHA256SUMS.txt, FILE_SIZES.txt rebuilt accordingly) was uploaded at delta_update_commit ' + c2.sha + '; the 5 changed files were anonymously re-read at ' + c2.sha + ' (5/5 match) and the other 49 files are unchanged blobs verified at ' + verify.delta_base_commit + '. REMOTE_VERIFY.json is appended as a follow-up commit and self-read via GitHub contents API.'
  verify.verified_at = new Date().toISOString()
  const vbuf = Buffer.from(JSON.stringify(verify, null, 2) + '\n'); fs.writeFileSync(path.join(ev, 'REMOTE_VERIFY.json'), vbuf)
  const vsha = sha(vbuf); const vblob = ghJson([`repos/${repo}/git/blobs`], { content: vbuf.toString('base64'), encoding: 'base64' })
  const vtree = ghJson([`repos/${repo}/git/trees`], { base_tree: tree.sha, tree: [{ path: `${dir}/REMOTE_VERIFY.json`, mode: '100644', type: 'blob', sha: vblob.sha }] })
  const c3 = ghJson([`repos/${repo}/git/commits`], { message: 'Update REMOTE_VERIFY.json for ' + dir + ' (delta re-read 5/5; total 54/54)', tree: vtree.sha, parents: [c2.sha] })
  const upd3 = ghJson(['-X', 'PATCH', `repos/${repo}/git/refs/heads/main`], { sha: c3.sha, force: false }); console.log('verify commit=' + c3.sha + ' ref main -> ' + upd3.object.sha)
  const api = ghJson([`repos/${repo}/contents/${dir}/REMOTE_VERIFY.json?ref=${c3.sha}`]); const selfBuf = Buffer.from(api.content.replace(/\n/g, ''), 'base64'); const selfOk = selfBuf.length === vbuf.length && sha(selfBuf) === vsha
  console.log('REMOTE_VERIFY self readback: size=' + selfBuf.length + ' sha_match=' + selfOk)
  const summaryPath = path.join(work, 'recheck-upload-summary.json'); const summary = JSON.parse(fs.readFileSync(summaryPath, 'utf8'))
  Object.assign(summary, { delta_update_commit: c2.sha, delta_tree: tree.sha, delta_changed_files: changed, delta_readback: results.map(r => ({ path: `${dir}/${r.rel}`, size: r.size, sha256: r.sha, match: true })), delta_readback_all_match: true, verify_commit_2: c3.sha, verify_tree_2: vtree.sha, verify_blob_sha_2: vblob.sha, verify_local_sha256_2: vsha, verify_remote_sha256_2: sha(selfBuf), verify_self_match_2: selfOk, verify_size_2: vbuf.length, final_main: upd3.object.sha })
  fs.writeFileSync(summaryPath, JSON.stringify(summary, null, 2)); console.log('DELTA_DONE')
}
main().catch(e => { console.error('DELTA_FAILED', e); process.exit(1) })
