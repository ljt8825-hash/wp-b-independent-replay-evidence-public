$ErrorActionPreference='SilentlyContinue'
"checkedAt=$(Get-Date -Format o)"
"hostname=$env:COMPUTERNAME user=$env:USERNAME os=$([Environment]::OSVersion.VersionString)"
foreach($c in 'docker','podman','nerdctl'){ $x=Get-Command $c -ErrorAction SilentlyContinue; "$c=" + $(if($x){$x.Source}else{'NOT_FOUND'}) }
"wsl_distros=" + ((wsl -l -q 2>$null | Where-Object {$_.Trim()}) -join ',')
foreach($v in 'DB_HOST','DB_PASSWORD','PGPASSWORD','PROD_PG_URL','COS_SECRET_ID','COS_SECRET_KEY','TENCENT_SECRET_ID','TENCENT_SECRET_KEY','WECHAT_APPID','WECHAT_SECRET'){ "$v=" + [bool]([Environment]::GetEnvironmentVariable($v)) }
"ssh_key_exists=" + (Test-Path 'C:\Users\honey\.ssh\h5_mobile_deploy2')
