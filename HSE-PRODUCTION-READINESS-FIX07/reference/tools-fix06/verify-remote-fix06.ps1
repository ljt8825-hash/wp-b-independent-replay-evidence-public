param(
  [string]$Repo = 'ljt8825-hash/wp-b-independent-replay-evidence-public',
  [string]$Prefix = 'HSE-PRODUCTION-READINESS-FIX06',
  [string]$Manifest = 'F:\hse-production-readiness-fix06\delivery\remote-upload-manifest.json',
  [string]$OutDir = 'F:\hse-production-readiness-fix06\delivery\remote-verification'
)
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
if (Test-Path $OutDir) { Remove-Item $OutDir -Recurse -Force }
New-Item -ItemType Directory -Path $OutDir -Force | Out-Null

function Get-GhJson([string]$path) {
  $raw = (& gh api $path 2>&1)
  if ($LASTEXITCODE -ne 0) { throw "gh api failed: $path :: $raw" }
  return (($raw -join "`n") | ConvertFrom-Json)
}
function Get-BlobBytes([string]$repo, [string]$sha) {
  $j = Get-GhJson "repos/$repo/git/blobs/$sha"
  if ($j.encoding -ne 'base64') { throw "unexpected blob encoding $($j.encoding) for $sha" }
  $arr = [Convert]::FromBase64String(($j.content -replace '\s',''))
  return ,([byte[]]$arr)
}
function Get-LocalSha256([byte[]]$bytes) {
  $h = [Security.Cryptography.SHA256]::Create()
  try { return ([BitConverter]::ToString($h.ComputeHash([byte[]]$bytes)) -replace '-','').ToLowerInvariant() } finally { $h.Dispose() }
}

$m = Get-Content -LiteralPath $Manifest -Raw | ConvertFrom-Json
$commit = Get-GhJson "repos/$Repo/git/commits/$($m.commit)"
$ref = Get-GhJson "repos/$Repo/git/ref/heads/main"
$tree = Get-GhJson "repos/$Repo/git/trees/$($m.tree)?recursive=1"
$remoteBlobs = @($tree.tree | Where-Object { $_.type -eq 'blob' -and $_.path.StartsWith("$Prefix/") })
$remoteMap = @{}
foreach ($b in $remoteBlobs) { $remoteMap[$b.path] = $b }

$errors = New-Object System.Collections.Generic.List[string]
$verified = New-Object System.Collections.Generic.List[object]
$blobCache = @{}
$localDir = $m.deliveryDir
foreach ($it in $m.items) {
  $remotePath = "$Prefix/$($it.rel)"
  $remoteEntry = $remoteMap[$remotePath]
  if ($null -eq $remoteEntry) { $errors.Add("remote path missing: $remotePath"); continue }
  if ([int64]$remoteEntry.size -ne [int64]$it.size) { $errors.Add("remote tree size mismatch: $remotePath remote=$($remoteEntry.size) local=$($it.size)") }
  $localPath = if ($it.rel -eq $m.zipName) { Join-Path (Split-Path $Manifest -Parent) $it.rel } else { Join-Path $localDir ($it.rel -replace '/','\') }
  $localBytes = [IO.File]::ReadAllBytes($localPath)
  $localSha256 = Get-LocalSha256 $localBytes
  if ($localBytes.Length -ne [int64]$it.size) { $errors.Add("local size mismatch vs manifest: $($it.rel)") }
  if ($localSha256 -ne $it.sha256) { $errors.Add("local sha256 mismatch vs manifest: $($it.rel)") }
  if (-not $blobCache.ContainsKey($remoteEntry.sha)) { $blobCache[$remoteEntry.sha] = Get-BlobBytes $Repo $remoteEntry.sha }
  $remoteBytes = $blobCache[$remoteEntry.sha]
  $remoteSha256 = Get-LocalSha256 $remoteBytes
  if ($remoteBytes.Length -ne $localBytes.Length) { $errors.Add("remote blob size mismatch: $remotePath remote=$($remoteBytes.Length) local=$($localBytes.Length)") }
  if ($remoteSha256 -ne $localSha256) { $errors.Add("remote blob sha256 mismatch: $remotePath remote=$remoteSha256 local=$localSha256") }
  if ($remoteEntry.sha -ne $it.blobSha) { $errors.Add("remote git blob sha mismatch: $remotePath remote=$($remoteEntry.sha) manifest=$($it.blobSha)") }
  $verified.Add([ordered]@{
    path = $remotePath; rel = $it.rel; size = $localBytes.Length; sha256 = $localSha256; gitBlobSha = $remoteEntry.sha;
    remoteTreeSize = [int64]$remoteEntry.size; remoteBlobDecodedSize = $remoteBytes.Length; match = ($remoteSha256 -eq $localSha256 -and $remoteBytes.Length -eq $localBytes.Length -and $remoteEntry.sha -eq $it.blobSha)
  })
}
$localPaths = @($m.items | ForEach-Object { "$Prefix/$($_.rel)" } | Sort-Object)
$remotePaths = @($remoteBlobs | ForEach-Object { $_.path } | Sort-Object)
$comparePaths = Compare-Object -ReferenceObject $localPaths -DifferenceObject $remotePaths
if ($comparePaths) { foreach ($c in $comparePaths) { $errors.Add("path set diff: $($c.SideIndicator) $($c.InputObject)") } }

$zipItem = $m.items | Where-Object { $_.rel -eq $m.zipName } | Select-Object -First 1
$remoteZipEntry = $remoteMap["$Prefix/$($m.zipName)"]
$remoteZipBytes = Get-BlobBytes $Repo $remoteZipEntry.sha
$remoteZipPath = Join-Path $OutDir 'remote-deliverables.zip'
[IO.File]::WriteAllBytes($remoteZipPath, $remoteZipBytes)
$remoteZipSha = Get-LocalSha256 $remoteZipBytes
if ($remoteZipSha -ne $m.zipSha256) { $errors.Add("remote ZIP sha256 mismatch: remote=$remoteZipSha manifest=$($m.zipSha256)") }
if ($remoteZipBytes.Length -ne [int64]$m.zipSize) { $errors.Add("remote ZIP size mismatch: remote=$($remoteZipBytes.Length) manifest=$($m.zipSize)") }
$extractDir = Join-Path $OutDir 'extracted'
Expand-Archive -LiteralPath $remoteZipPath -DestinationPath $extractDir -Force
$zipRoot = Join-Path $extractDir $Prefix
$extracted = @(Get-ChildItem -LiteralPath $zipRoot -Recurse -File | Sort-Object FullName)
$localFolder = @(Get-ChildItem -LiteralPath $localDir -Recurse -File | Sort-Object FullName)
if ($extracted.Count -ne $localFolder.Count) { $errors.Add("remote ZIP extracted file count mismatch: extracted=$($extracted.Count) localFolder=$($localFolder.Count)") }
$zipMismatch = 0
foreach ($lf in $localFolder) {
  $rel = $lf.FullName.Substring($localDir.Length + 1)
  $ef = Join-Path $zipRoot $rel
  if (-not (Test-Path -LiteralPath $ef)) { $errors.Add("remote ZIP missing: $rel"); $zipMismatch++; continue }
  $eb = [IO.File]::ReadAllBytes($ef); $lb = [IO.File]::ReadAllBytes($lf.FullName)
  if ($eb.Length -ne $lb.Length -or (Get-LocalSha256 $eb) -ne (Get-LocalSha256 $lb)) { $errors.Add("remote ZIP content mismatch: $rel"); $zipMismatch++ }
}

$sumErrors = 0
$sumLines = Get-Content -LiteralPath (Join-Path $zipRoot 'SHA256SUMS.txt') -Encoding UTF8
foreach ($line in $sumLines) {
  if ($line -notmatch '^([0-9a-f]{64})  (.+)$') { $errors.Add("bad SHA256SUMS line: $line"); $sumErrors++; continue }
  $expected = $Matches[1]; $rel = $Matches[2]
  $fp = Join-Path $zipRoot ($rel -replace '/','\')
  if (-not (Test-Path -LiteralPath $fp)) { $errors.Add("SHA256SUMS path missing: $rel"); $sumErrors++; continue }
  $actual = Get-LocalSha256 ([IO.File]::ReadAllBytes($fp))
  if ($actual -ne $expected) { $errors.Add("SHA256SUMS mismatch: $rel"); $sumErrors++ }
}
if ($sumLines.Count -ne ($localFolder.Count - 2)) { $errors.Add("SHA256SUMS line count mismatch: $($sumLines.Count) vs $($localFolder.Count - 2)") }
$sizeErrors = 0
$sizeLines = Get-Content -LiteralPath (Join-Path $zipRoot 'FILE_SIZES.txt') -Encoding UTF8
foreach ($line in $sizeLines) {
  if ($line -notmatch '^(\d+)\t(.+)$') { $errors.Add("bad FILE_SIZES line: $line"); $sizeErrors++; continue }
  $expected = [int64]$Matches[1]; $rel = $Matches[2]
  $fpLocal = Join-Path $zipRoot ($rel -replace '/','\')
  if (-not (Test-Path -LiteralPath $fpLocal)) { $errors.Add("FILE_SIZES path missing: $rel"); $sizeErrors++; continue }
  if ((Get-Item -LiteralPath $fpLocal).Length -ne $expected) { $errors.Add("FILE_SIZES mismatch: $rel"); $sizeErrors++ }
}
if ($sizeLines.Count -ne ($localFolder.Count - 2)) { $errors.Add("FILE_SIZES line count mismatch: $($sizeLines.Count) vs $($localFolder.Count - 2)") }

$result = [ordered]@{
  verifiedAt = (Get-Date).ToString('o')
  repo = $Repo
  prefix = $Prefix
  commit = $commit.sha
  tree = $commit.tree.sha
  parent = $commit.parents[0].sha
  refMain = $ref.object.sha
  refMatchesCommit = ($ref.object.sha -eq $commit.sha)
  commitMessage = $commit.message
  remoteBlobCountUnderPrefix = $remoteBlobs.Count
  manifestFileCount = @($m.items).Count
  filePathSetMatch = ($null -eq $comparePaths)
  perFileVerifiedCount = $verified.Count
  perFileAllMatch = (@($verified | Where-Object { -not $_.match }).Count -eq 0)
  perFile = $verified
  deliverableZip = [ordered]@{
    name = $m.zipName
    localSize = $m.zipSize
    remoteSize = $remoteZipBytes.Length
    localSha256 = $m.zipSha256
    remoteSha256 = $remoteZipSha
    remoteBlobSha = $remoteZipEntry.sha
    match = ($remoteZipSha -eq $m.zipSha256 -and $remoteZipBytes.Length -eq [int64]$m.zipSize)
    extractedFileCount = $extracted.Count
    localFolderFileCount = $localFolder.Count
    extractedMismatches = $zipMismatch
    sha256sumsLines = $sumLines.Count
    sha256sumsErrors = $sumErrors
    fileSizesLines = $sizeLines.Count
    fileSizesErrors = $sizeErrors
  }
  errorCount = $errors.Count
  errors = @($errors)
  allMatch = ($errors.Count -eq 0)
}
[IO.File]::WriteAllText((Join-Path $OutDir 'remote-verify.json'), ($result | ConvertTo-Json -Depth 8), $utf8)
Write-Output "commit=$($result.commit) tree=$($result.tree) parent=$($result.parent) refMatches=$($result.refMatchesCommit)"
Write-Output "remoteBlobs=$($remoteBlobs.Count) manifestItems=$(@($m.items).Count) verified=$($verified.Count) pathSetMatch=$($result.filePathSetMatch) perFileAllMatch=$($result.perFileAllMatch)"
Write-Output "zipMatch=$($result.deliverableZip.match) remoteZipSize=$($remoteZipBytes.Length) remoteZipSha=$remoteZipSha extractedFiles=$($extracted.Count) zipMismatch=$zipMismatch shaSums=$($sumLines.Count)/err=$sumErrors fileSizes=$($sizeLines.Count)/err=$sizeErrors"
Write-Output "errorCount=$($errors.Count) allMatch=$($result.allMatch)"
if ($errors.Count -gt 0) { $errors | ForEach-Object { Write-Output "ERR: $_" }; exit 1 }


