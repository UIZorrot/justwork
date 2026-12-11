$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
$packageJson = Get-Content (Join-Path $repoRoot "package.json") -Raw | ConvertFrom-Json
$version = $packageJson.version
$outDir = Join-Path $PSScriptRoot "out"
$distDir = Join-Path $repoRoot "dist"
$zipName = "justwork-chrome-store-v$version.zip"
$zipPath = Join-Path $outDir $zipName
$releaseEnvPath = Join-Path $repoRoot ".env.release"
$backendUrlLine = Get-Content $releaseEnvPath | Where-Object { $_ -match '^VITE_JUSTWORK_BACKEND_URL=' } | Select-Object -First 1
if (-not $backendUrlLine) {
  throw "VITE_JUSTWORK_BACKEND_URL is missing from .env.release"
}
$productionBackendUrl = ($backendUrlLine -split '=', 2)[1].Trim().Trim('"').Trim("'").TrimEnd('/')
if ($productionBackendUrl -notmatch '^https://') {
  throw "VITE_JUSTWORK_BACKEND_URL must use HTTPS for Chrome Web Store builds"
}

# 保留以往版本的 ZIP，防止本次打包覆盖其他版本。
New-Item -ItemType Directory -Path $outDir -Force | Out-Null

Push-Location $repoRoot
try {
  $env:JUSTWORK_CHROME_STORE = "1"
  $env:VITE_JUSTWORK_BACKEND_URL = $productionBackendUrl
  # 调用构建脚本所用的本地工具，避免机器上的包管理器版本影响发布。
  node node_modules/vite/bin/vite.js build --mode release
  if ($LASTEXITCODE -ne 0) {
    throw "Chrome Web Store build failed (exit $LASTEXITCODE)"
  }
  node scripts/sanitize-chrome-store-dist.mjs
  if ($LASTEXITCODE -ne 0) {
    throw "Chrome Web Store cleanup failed (exit $LASTEXITCODE)"
  }
}
finally {
  Remove-Item Env:JUSTWORK_CHROME_STORE -ErrorAction SilentlyContinue
  Remove-Item Env:VITE_JUSTWORK_BACKEND_URL -ErrorAction SilentlyContinue
  Pop-Location
}

if (-not (Test-Path $distDir)) {
  throw "dist directory not found after build"
}

$validateScript = Join-Path $PSScriptRoot "validate-chrome-store-zip.py"
python $validateScript $distDir $zipPath $version $productionBackendUrl
if ($LASTEXITCODE -ne 0) {
  throw "Chrome Web Store ZIP validation failed (exit $LASTEXITCODE)"
}

$rootZip = Join-Path $repoRoot $zipName
Copy-Item -Force $zipPath $rootZip
Write-Host "Created Chrome Web Store package: $zipPath"
Write-Host "Copied to: $rootZip"
