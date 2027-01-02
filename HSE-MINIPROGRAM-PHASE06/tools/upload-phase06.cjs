// PHASE05 证据上传 + curl 逐文件匿名回读 + REMOTE_VERIFY.json 追加提交与自回读
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { spawnSync } = require('child_process')

const ev = process.argv[2]
const dir = 'HSE-MINIPROGRAM-PHASE06'
const repo = 'ljt8825-hash/wp-b-independent-replay-evidence-public'
const work = 'G:/hse-dashboard/HSE-MINIPROGRAM-PHASE06-upload-tmp'
fs.mkdirSync(work, { recursive: true })
const tmpDir = path.join(work, 'p06-tmp')
fs.mkdirSync(tmpDir, { recursive: true })

function gh(args, inputObj) {
  const a = ['api'].concat(args)
  let input
  if (inputObj) { input = path.join(work, '_gh_input.json'); fs.writeFileSync(input, JSON.stringify(inputObj)); a.push('--input', input) }
  const r = spawnSync('gh', a, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (r.status !== 0) throw new Error('gh api failed: ' + args.join(' ') + '\n' + r.stderr + r.stdout)
  return r.stdout
}
function ghJson(args, inputObj) { return JSON.parse(gh(args, inputObj)) }
function walk(d, root = d, acc = []) {
  for (const n of fs.readdirSync(d)) {
    const p = path.join(d, n)
    const st = fs.statSync(p)
    if (st.isDirectory()) walk(p, root, acc); else acc.push(path.relative(root, p).replace(/\\/g, '/'))
  }
  return acc
}
function sleep(sec) { spawnSync(process.platform === 'win32' ? 'ping' : 'sleep', process.platform === 'win32' ? ['-n', String(sec + 1), '127.0.0.1'] : [String(sec)]) }
function curlGet(url, outFile) {
  const r = spawnSync('curl.exe', ['-sS', '-L', '--retry', '2', '--retry-delay', '2', '--max-time', '180', '-o', outFile, '-w', '%{http_code}', url], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
  return { code: (r.stdout || '').trim(), status: r.status, err: (r.stderr || '').trim() }
}

async function main() {
  const ref = ghJson([`repos/${repo}/git/ref/heads/main`])
  const head = ref.object.sha
  const headCommit = ghJson([`repos/${repo}/git/commits/${head}`])
  const baseTree = headCommit.tree.sha
  console.log('base main=' + head + ' tree=' + baseTree)

  const rels = walk(ev).filter((r) => r !== 'REMOTE_VERIFY.json').sort()
  console.log('files to upload=' + rels.length)
  const treeEntries = []
  const meta = []
  let i = 0
  for (const rel of rels) {
    const buf = fs.readFileSync(path.join(ev, rel))
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex')
    const blob = ghJson([`repos/${repo}/git/blobs`], { content: buf.toString('base64'), encoding: 'base64' })
    treeEntries.push({ path: `${dir}/${rel}`, mode: '100644', type: 'blob', sha: blob.sha })
    meta.push({ rel, size: buf.length, sha256 })
    i++
    if (i % 5 === 0 || i === rels.length) console.log('blob', i + '/' + rels.length)
  }
  const tree = ghJson([`repos/${repo}/git/trees`], { base_tree: baseTree, tree: treeEntries })
  console.log('tree=' + tree.sha)
  const msg = 'Add HSE-MINIPROGRAM-PHASE06 (isolated local validation evidence: 7-page local API 31 PASS/3 blocked/2 observation/2 contract mismatch, 26-page render 26/26, interaction 85/85 mock, S15 15/15, FIX01 27/27, invariants 127/0, original 157/157 protected)'
  const commit = ghJson([`repos/${repo}/git/commits`], { message: msg, tree: tree.sha, parents: [head] })
  console.log('commit=' + commit.sha)
  fs.writeFileSync(path.join(work, 'p06-commit.txt'), commit.sha)
  const updated = ghJson(['-X', 'PATCH', `repos/${repo}/git/refs/heads/main`], { sha: commit.sha, force: false })
  console.log('ref main -> ' + updated.object.sha)

  const results = []
  let passed = 0, failed = 0
  const t0 = Date.now()
  for (const m of meta) {
    const url = `https://raw.githubusercontent.com/${repo}/${commit.sha}/${dir}/${m.rel.split('/').map(encodeURIComponent).join('/')}`
    let ok = false, last = ''
    for (let attempt = 1; attempt <= 5 && !ok; attempt++) {
      const tmp = path.join(tmpDir, 'dl_' + crypto.createHash('md5').update(m.rel).digest('hex'))
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp) } catch {}
      const r = curlGet(url, tmp)
      if (r.code === '200' && fs.existsSync(tmp)) {
        const rb = fs.readFileSync(tmp)
        const rh = crypto.createHash('sha256').update(rb).digest('hex')
        if (rb.length === m.size && rh === m.sha256) {
          ok = true
          results.push({ path: `${dir}/${m.rel}`, local_size: m.size, remote_size: rb.length, local_sha256: m.sha256, remote_sha256: rh, match: true })
        } else { last = `size/sha mismatch local=${m.size}/${m.sha256} remote=${rb.length}/${rh}` }
      } else { last = `http=${r.code} curl_status=${r.status} err=${r.err}` }
      if (!ok) { console.log(`retry ${attempt} ${m.rel} :: ${last}`); sleep(3) }
    }
    if (ok) passed++; else { failed++; results.push({ path: `${dir}/${m.rel}`, local_size: m.size, local_sha256: m.sha256, error: last, match: false }) }
    console.log(`readback ${results.length}/${meta.length} ${ok ? 'OK' : 'FAIL'} ${m.rel}${ok ? '' : ' :: ' + last} elapsed=${Math.round((Date.now()-t0)/1000)}s`)
  }
  const verify = {
    task: 'HSE-MINIPROGRAM-PHASE06',
    repo,
    directory: dir,
    base_main: head,
    base_tree: baseTree,
    content_commit: commit.sha,
    content_tree: tree.sha,
    parent_commit: head,
    verify_method: 'anonymous GET https://raw.githubusercontent.com/<repo>/<content_commit>/<dir>/<path> via curl.exe; compare byte length + sha256',
    verification_notes: `${meta.length} content files were uploaded in one commit: ${meta.length - 2} evidence/source files excluding REMOTE_VERIFY.json plus SHA256SUMS.txt and FILE_SIZES.txt. Every one of the ${meta.length} files was read back anonymously one by one and compared by byte length and sha256. REMOTE_VERIFY.json itself was appended as a follow-up commit and read back via GitHub contents API (self size/sha match recorded in upload summary). SHA256SUMS.txt/FILE_SIZES.txt exclude REMOTE_VERIFY.json by design.`,
    verified_at: new Date().toISOString(),
    total_files: meta.length,
    passed,
    failed,
    all_match: failed === 0 && passed === meta.length,
    files: results,
  }
  fs.writeFileSync(path.join(ev, 'REMOTE_VERIFY.json'), JSON.stringify(verify, null, 2) + '\n')
  console.log('READBACK total=' + meta.length + ' passed=' + passed + ' failed=' + failed + ' all_match=' + verify.all_match)

  const vbuf = fs.readFileSync(path.join(ev, 'REMOTE_VERIFY.json'))
  const vsha = crypto.createHash('sha256').update(vbuf).digest('hex')
  const vblob = ghJson([`repos/${repo}/git/blobs`], { content: vbuf.toString('base64'), encoding: 'base64' })
  const vtree = ghJson([`repos/${repo}/git/trees`], { base_tree: tree.sha, tree: [{ path: `${dir}/REMOTE_VERIFY.json`, mode: '100644', type: 'blob', sha: vblob.sha }] })
  const vcommit = ghJson([`repos/${repo}/git/commits`], { message: 'Add REMOTE_VERIFY.json for ' + dir + ' (' + passed + '/' + meta.length + ' files read back)', tree: vtree.sha, parents: [commit.sha] })
  const vupdated = ghJson(['-X', 'PATCH', `repos/${repo}/git/refs/heads/main`], { sha: vcommit.sha, force: false })
  console.log('REMOTE_VERIFY commit=' + vcommit.sha + ' ref main -> ' + vupdated.object.sha)
  const api = ghJson([`repos/${repo}/contents/${dir}/REMOTE_VERIFY.json?ref=${vcommit.sha}`])
  const selfBuf = Buffer.from(api.content.replace(/\n/g, ''), 'base64')
  const selfSha = crypto.createHash('sha256').update(selfBuf).digest('hex')
  const selfOk = selfBuf.length === vbuf.length && selfSha === vsha
  console.log('REMOTE_VERIFY self readback: size=' + selfBuf.length + ' sha_match=' + selfOk)
  fs.writeFileSync(path.join(work, 'p06-upload-summary.json'), JSON.stringify({
    task: 'HSE-MINIPROGRAM-PHASE06',
    base_main: head, content_commit: commit.sha, content_tree: tree.sha, files: meta.length, passed, failed,
    verify_commit: vcommit.sha, verify_tree: vtree.sha, verify_blob_sha: vblob.sha, verify_local_sha256: vsha, verify_remote_sha256: selfSha, verify_self_match: selfOk,
    verify_size: vbuf.length, final_main: vupdated.object.sha, remote_verify_commit: vupdated.object.sha,
  }, null, 2))
  console.log('UPLOAD_DONE')
}
main().catch((e) => { console.error('UPLOAD_FAILED', e); process.exit(1) })

