[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$base = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
Push-Location -LiteralPath $base
try {
    # Each test verifies and extracts the original ZIP into its own temporary profile.
    [void][IO.Directory]::CreateDirectory((Join-Path $base 'build'))
    & node tests/browser-store.mjs
    if ($LASTEXITCODE -ne 0) { throw 'Edge local archive test failed.' }

    & node tests/bookmarks-ui.mjs
    if ($LASTEXITCODE -ne 0) { throw 'Edge bookmark view test failed.' }

    & node tests/new-tab.mjs
    if ($LASTEXITCODE -ne 0) { throw 'Edge new tab test failed.' }

    & node tests/web-search.mjs
    if ($LASTEXITCODE -ne 0) { throw 'Edge web search test failed.' }

    & node tests/smart-bar.mjs
    if ($LASTEXITCODE -ne 0) { throw 'Edge smart bar test failed.' }

    & node tests/settings-page.mjs
    if ($LASTEXITCODE -ne 0) { throw 'Edge standalone settings test failed.' }

    & node tests/merge-history.mjs
    if ($LASTEXITCODE -ne 0) { throw 'Edge history merge test failed.' }

    & node tests/native-delete.mjs
    if ($LASTEXITCODE -ne 0) { throw 'Edge native deletion test failed.' }

    & node tests/edge-folder.mjs --zip
    if ($LASTEXITCODE -ne 0) { throw 'Edge folder sync test failed.' }

    & node tests/toolbar-theme.mjs
    if ($LASTEXITCODE -ne 0) { throw 'Edge toolbar theme test failed.' }
} finally {
    Pop-Location
}
