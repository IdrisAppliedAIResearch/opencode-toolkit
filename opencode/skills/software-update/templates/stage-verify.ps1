# Downloads one file of a release to $env:TEMP and compares its SHA-256 with the published one.
#   .\stage-verify.ps1 -Url <address> -Sha256 <hex, from the release's API answer or SHA256SUMS.txt> [-Name <file name>]
# An interrupted download goes on where it stopped. Ends with 1 if anything is wrong. Extract into a new folder with
# the version in its name, never over an installation that runs.
param([Parameter(Mandatory)][string]$Url, [Parameter(Mandatory)][string]$Sha256, [string]$Name = ([Uri]$Url).Segments[-1])
$file = Join-Path $env:TEMP $Name
if (-not (Test-Path -LiteralPath $file)) {
    & curl.exe --fail -sS -L -C - --retry 5 --retry-delay 3 --retry-all-errors -o "$file.part" $Url
    if ($LASTEXITCODE) { Write-Host "NOT downloaded: curl ended with $LASTEXITCODE. What there is stays in $file.part"; exit 1 }
    Move-Item -LiteralPath "$file.part" $file
}
$is = (Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash
if ($is -ne $Sha256.Trim()) { Write-Host "WRONG: $file has $is, published is $Sha256. Do not use it."; exit 1 }
Write-Host "OK: $file, $([math]::Round((Get-Item -LiteralPath $file).Length / 1MB, 1)) MB, $is"
