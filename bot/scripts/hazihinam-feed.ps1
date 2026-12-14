# Publishes Hazi Hinam's file list for the nightly price job.
#
# Hazi Hinam's portal answers Israeli addresses only, and the nightly job runs
# on GitHub's servers abroad. This script runs on a computer in Israel, reads
# the list of file names (a few kilobytes, no browser), and puts it on the
# repository's "hazihinam-feed" branch, where the nightly job picks it up.
#
# The branch holds one file and one commit, replaced each time, so it never
# grows. Nothing in the working folder, the index or main is touched.
# Run every few hours by a scheduled task; see bot/README or the setup notes.

$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$log = Join-Path $env:LOCALAPPDATA 'shopping-cart-hazihinam-feed.log'
$listing = Join-Path $env:TEMP 'hazihinam-listing.json'

function Write-Log($text) {
  "$(Get-Date -Format 'yyyy-MM-dd HH:mm') $text" | Add-Content -Path $log -Encoding utf8
}

try {
  Set-Location $repo
  # git and node report progress on stderr even when they succeed; under
  # 'Stop', Windows PowerShell would treat that as a failure. Success is
  # judged by their exit codes below instead.
  $ErrorActionPreference = 'Continue'
  $summary = & node bot/src/hazihinam-feed.js $listing 2>&1
  if ($LASTEXITCODE -ne 0) { throw "reading the list failed: $summary" }

  $blob = (& git hash-object -w $listing).Trim()
  # The tree is built in an index file of its own, never the repository's.
  # (Piping a line into git mktree instead adds Windows' \r to the file name.)
  $env:GIT_INDEX_FILE = Join-Path $env:TEMP 'hazihinam-feed.index'
  Remove-Item $env:GIT_INDEX_FILE -ErrorAction SilentlyContinue
  & git update-index --add --cacheinfo "100644,$blob,listing.json"
  $tree = (& git write-tree).Trim()
  Remove-Item Env:GIT_INDEX_FILE
  $commit = (& git commit-tree $tree -m 'Hazi Hinam file list').Trim()
  & git push --quiet --force origin "${commit}:refs/heads/hazihinam-feed" 2>&1 | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "git push failed (exit $LASTEXITCODE)" }

  Write-Log "published: $summary"
} catch {
  Write-Log "failed: $_"
  exit 1
}
