# 把这台 Windows 接到 DSH-projects。不带代码时，装完在页面「助理设置 → 电脑」里点「同意」；带代码（DSH_CODE）时直接接上。
& {
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
try { [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false } catch {}
$Base = '__BASE__'
$NodeVersion = '__NODE__'
# 每次下载有时间限制，断了再试两次。
function Get-Web($url, $file, $seconds = 60) {
  for ($n = 1; ; $n++) {
    try {
      if ($file) { Invoke-WebRequest -UseBasicParsing -TimeoutSec $seconds $url -OutFile $file; return }
      return (Invoke-WebRequest -UseBasicParsing -TimeoutSec $seconds $url).Content
    } catch { if ($n -ge 3) { throw }; Start-Sleep -Seconds 2 }
  }
}
$Dir = if ($env:DSH_COMPUTER_HOME) { $env:DSH_COMPUTER_HOME } else { Join-Path $env:LOCALAPPDATA 'dsh-computer' }
$App = Join-Path $Dir 'app'
New-Item -ItemType Directory -Force -Path $App | Out-Null
function Test-Node($p) {
  if (-not $p -or -not (Test-Path -LiteralPath $p)) { return $false }
  try { $v = & $p -p 'process.versions.node' 2>$null; return ([int]($v -split '\.')[0]) -ge 20 } catch { return $false }
}
$found = Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1
function Test-Best($p) { if (-not (Test-Node $p)) { return $false }; try { return (& $p -p 'typeof require("zlib").zstdDecompressSync' 2>$null) -eq 'function' } catch { return $false } }
$Node = @((Join-Path $Dir 'node\node.exe'), $(if ($found) { $found.Source }), (Join-Path $env:ProgramFiles 'nodejs\node.exe')) | Where-Object { Test-Node $_ } | Sort-Object { if (Test-Best $_) { 0 } else { 1 } } | Select-Object -First 1
if (-not $Node) {
  $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64' -or $env:PROCESSOR_ARCHITEW6432 -eq 'ARM64') { 'arm64' } else { 'x64' }
  $name = "node-$NodeVersion-win-$arch"
  Write-Host '正在下载 Node（运行它需要）……'
  $tmp = Join-Path ([IO.Path]::GetTempPath()) ([Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $tmp | Out-Null
  try {
    $ok = $false
    foreach ($site in 'https://nodejs.org/dist', 'https://registry.npmmirror.com/-/binary/node') {
      try {
        Get-Web "$site/$NodeVersion/$name.zip" (Join-Path $tmp 'node.zip') 600
        Get-Web "$site/$NodeVersion/SHASUMS256.txt" (Join-Path $tmp 'sums.txt')
        $ok = $true; break
      } catch {}
    }
    if (-not $ok) { Write-Host 'Node 下载失败，检查网络后再跑一次这条命令。'; return }
    $line = Get-Content (Join-Path $tmp 'sums.txt') | Where-Object { $_ -match (' ' + [regex]::Escape("$name.zip") + '$') } | Select-Object -First 1
    $want = if ($line) { ($line -split '\s+')[0] } else { '' }
    $got = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $tmp 'node.zip')).Hash.ToLower()
    if (-not $want -or $want.ToLower() -ne $got) { Write-Host '下载的 Node 校验不对，没有继续。'; return }
    Expand-Archive -LiteralPath (Join-Path $tmp 'node.zip') -DestinationPath $tmp
    $to = Join-Path $Dir 'node'
    if (Test-Path -LiteralPath $to) { Remove-Item -Recurse -Force -LiteralPath $to }
    Move-Item -LiteralPath (Join-Path $tmp $name) -Destination $to
    $Node = Join-Path $to 'node.exe'
  } finally { Remove-Item -Recurse -Force -LiteralPath $tmp -ErrorAction SilentlyContinue }
}
$list = Get-Web "$Base/computer/program.json" | ConvertFrom-Json
foreach ($f in $list.files) {
  if ($f.name -notmatch '^[a-z]+\.mjs$') { throw '文件名不对' }
  $new = Join-Path $App ($f.name + '.new')
  Get-Web "$Base/computer/program/$($f.name)" $new
  if ((Get-FileHash -Algorithm SHA256 -LiteralPath $new).Hash.ToLower() -ne $f.sha256) { throw "$($f.name) 校验不对" }
}
# 都下载好、校验过了才换。换下来的旧文件另存一份，有人在这台电脑上改过也不会丢。
$Old = Join-Path $Dir ('old-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
foreach ($f in $list.files) {
  $file = Join-Path $App $f.name
  if ((Test-Path -LiteralPath $file) -and (Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash.ToLower() -ne $f.sha256) {
    New-Item -ItemType Directory -Force -Path $Old | Out-Null
    Copy-Item -LiteralPath $file -Destination $Old
  }
  Move-Item -Force -LiteralPath ($file + '.new') -Destination $file
}
if (Test-Path -LiteralPath $Old) { Write-Host "换成了新版，旧文件存在 $Old" }
$env:DSH_COMPUTER_HOME = $Dir
& $Node (Join-Path $App 'main.mjs') install --base $Base
Remove-Item Env:DSH_CODE, Env:DSH_COMPUTER_HOME -ErrorAction SilentlyContinue
}
