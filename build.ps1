[CmdletBinding()]
param([switch]$Test, [switch]$EdgeTest)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
Push-Location -LiteralPath $PSScriptRoot
try {
    if ($Test -or $EdgeTest) {
        foreach ($file in Get-ChildItem -LiteralPath 'extension' -File -Filter '*.js' -Recurse) {
            & node --check $file.FullName
            if ($LASTEXITCODE -ne 0) { throw "Syntax error in $($file.Name)" }
        }
        & node --test tests/browser-query.test.mjs tests/records.test.mjs tests/folder-sync.test.mjs tests/library.test.mjs tests/address.test.mjs tests/omnibox.test.mjs tests/smart-rank.test.mjs tests/smart-tabs.test.mjs tests/smart-remote.test.mjs
        if ($LASTEXITCODE -ne 0) { throw 'Extension unit tests failed.' }
    }

    & python -X utf8 store-tools/build-store.py
    if ($LASTEXITCODE -ne 0) { throw 'Edge Add-ons package build failed.' }

    if ($EdgeTest) {
        & .\store-tools\Test-Store.ps1
    }
} finally {
    Pop-Location
}
