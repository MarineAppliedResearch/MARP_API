<#
.SYNOPSIS
    Exports every table of an Access database to CSV at full numeric precision (#393).

.DESCRIPTION
    The first half of loading processed position data: this turns an Access deliverable
    into one CSV per table, and scripts/load-position-data.js reads those.

    Two things it does that a plain Access export does not, both deliberate:

    - It works on a copy. The source file is copied to a temporary folder and only the
      copy is opened, so the deliverable is never locked, written or compacted.
    - It keeps full precision. Access's text export writes each number in its field's
      display format, which rounds latitude and longitude to two decimals -- about a
      kilometre. Each table is exported through a query that wraps every floating or
      decimal field in CStr, which keeps every digit.

    Windows only, and needs Microsoft Access installed: it drives Access itself, because
    the ACE engine is not registered for other programs on a click-to-run install.

.EXAMPLE
    powershell -NoProfile -File scripts\export-access-tables.ps1 -Database "D:\data\CAMPA 2024_Submit.accdb" -Out .marp\local\position-data\campa2024

.NOTES
    Refs MarineAppliedResearch/MARP_API#393.
#>
param(
    [Parameter(Mandatory = $true)] [string]$Database,
    [Parameter(Mandatory = $true)] [string]$Out
)
$ErrorActionPreference = 'Stop'

$source = (Resolve-Path -LiteralPath $Database).Path
New-Item -ItemType Directory -Force -Path $Out | Out-Null
$Out = (Resolve-Path -LiteralPath $Out).Path

# Work on a copy, so the deliverable is never opened.
$work = Join-Path ([IO.Path]::GetTempPath()) ("marp-export-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $work | Out-Null
$copy = Join-Path $work ([IO.Path]::GetFileName($source))
Copy-Item -LiteralPath $source -Destination $copy
# The checksum is taken from the copy: same bytes, and it works while Access has the original open.
$hash = (Get-FileHash -LiteralPath $copy -Algorithm SHA256).Hash.ToLower()

# DAO field types that carry decimals: currency, single, double, decimal.
$decimalTypes = @(5, 6, 7, 20)

$access = New-Object -ComObject Access.Application
$access.Visible = $false
try {
    $access.OpenCurrentDatabase($copy, $false)
    $db = $access.CurrentDb()
    $tables = @()
    foreach ($t in $db.TableDefs) {
        if ($t.Name -notlike 'MSys*' -and $t.Name -notlike '~*') { $tables += $t.Name }
    }
    foreach ($table in $tables) {
        # A column alias may not repeat its own field's name unqualified, so qualify with T.
        $columns = foreach ($f in $db.TableDefs($table).Fields) {
            if ($decimalTypes -contains $f.Type) { 'CStr(T.[' + $f.Name + ']) AS [' + $f.Name + ']' }
            else { 'T.[' + $f.Name + ']' }
        }
        $query = 'zz_export_' + ($table -replace '[^A-Za-z0-9_]', '_')
        [void]$db.CreateQueryDef($query, 'SELECT ' + ($columns -join ', ') + ' FROM [' + $table + '] AS T')
        $file = Join-Path $Out (($table -replace '[^A-Za-z0-9_]', '_') + '.csv')
        $access.DoCmd.TransferText(2, [Type]::Missing, $query, $file, $true)
        $rows = $db.OpenRecordset('SELECT COUNT(*) FROM [' + $table + ']').Fields(0).Value
        Write-Output ("{0,-34} {1,10} rows -> {2}" -f $table, $rows, $file)
    }
    $access.CloseCurrentDatabase()
}
finally {
    $access.Quit()
    [void][Runtime.InteropServices.Marshal]::ReleaseComObject($access)
    Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
}

# The deliverable's checksum, which the loader records against every row.
Set-Content -LiteralPath (Join-Path $Out 'source.json') -Encoding utf8 -Value (@{
    source_file = [IO.Path]::GetFileName($source); source_sha256 = $hash; exported_at = (Get-Date).ToUniversalTime().ToString('o')
} | ConvertTo-Json)
Write-Output "source $([IO.Path]::GetFileName($source)) sha256 $hash"
