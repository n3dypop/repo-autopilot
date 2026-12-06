<#
.SYNOPSIS
  Interactive & batch rollout script for onboarding child repositories to `repo-autopilot`.

.DESCRIPTION
  Wraps `scripts/rollout-repo.mjs` with secure masked secret prompting (`Read-Host -AsSecureString`)
  so `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` are entered at most once in memory (never echoed, stored
  on disk, or saved in shell history) and piped directly to `gh secret set` across all target repos,
  followed by:
    1. Safe-rollout onboarding (`refs/heads/autopilot-config`) + Admin-only Branch Ruleset protection
    2. CI check wait + onboarding PR squash-merge
    3. One manual `workflow_dispatch` gate verification run (`max_targets=1` or `ux-friction`)
    4. Automatic activation of staggered cron schedules (`--active`) once the manual gate succeeds

.EXAMPLE
  # End-to-end onboarding + secret setup + 1-run verification + schedule activation for one repo:
  pwsh ./scripts/Invoke-AutopilotRollout.ps1 -Repo OWNER/CHILD_REPO -Tier A -Flagless

.EXAMPLE
  # Roll out across multiple repositories (prompts for missing API keys only once):
  pwsh ./scripts/Invoke-AutopilotRollout.ps1 -Repo OWNER/REPO_A,OWNER/REPO_B -Tier A -Flagless

.EXAMPLE
  # Only perform safe setup + Branch Ruleset protection (leave PR open without running paid checks):
  pwsh ./scripts/Invoke-AutopilotRollout.ps1 -Repo OWNER/CHILD_REPO -Phase setup -Flagless -SkipSecretPrompt
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string[]]$Repo,

  [ValidateSet('S', 'A', 'B')]
  [string]$Tier = 'A',

  [ValidateSet('setup', 'merge', 'verify', 'activate', 'protect-only', 'secrets-only', 'full')]
  [string]$Phase = 'full',

  [ValidateSet('', 'node', 'python', 'go')]
  [string]$Runtime = '',

  [ValidateSet('auto', 'nightly-tests', 'ux-friction', 'pm-ideation', 'weekly-audit')]
  [string]$VerifyLayer = 'auto',

  [ValidateRange(1, 10)]
  [int]$MaxTargets = 1,

  [string]$Focus = '',

  [switch]$Flagless,
  [switch]$MigrateFromRepo,
  [switch]$OverwriteConfig,
  [switch]$NoStagger,
  [switch]$NoRuleset,
  [switch]$NoWaitChecks,
  [switch]$NoAutoMerge,
  [switch]$PrivateEngine,
  [switch]$SkipSecretPrompt,
  [switch]$IncludeCostWebhook,
  [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$RepoList = @(
  $Repo |
    ForEach-Object { $_ -split ',' } |
    ForEach-Object { $_.Trim() } |
    Where-Object { $_ -ne '' } |
    Select-Object -Unique
)
if ($RepoList.Count -eq 0) {
  throw 'Specify at least one repository in -Repo (e.g. OWNER/REPO).'
}

function ConvertFrom-SecureToPlain([securestring]$Secure) {
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($Secure)
  try {
    return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
  } finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
  }
}

if (-not $DryRun -and -not $SkipSecretPrompt -and $Phase -notin @('protect-only')) {
  $RequiredSecrets = @('ANTHROPIC_API_KEY', 'OPENAI_API_KEY')
  if ($PrivateEngine) { $RequiredSecrets += 'AUTOPILOT_PAT' }
  if ($IncludeCostWebhook) { $RequiredSecrets += @('COST_WEBHOOK_URL', 'COST_WEBHOOK_TOKEN') }

  $MissingBySecret = @{}
  foreach ($s in $RequiredSecrets) { $MissingBySecret[$s] = [System.Collections.Generic.List[string]]::new() }

  foreach ($r in $RepoList) {
    $existingRaw = & gh secret list --repo $r 2>$null
    $existingNames = @(
      ($existingRaw -split "`r?`n") |
        ForEach-Object { ($_ -split '\s+')[0] } |
        Where-Object { $_ }
    )
    foreach ($s in $RequiredSecrets) {
      if ($existingNames -notcontains $s) {
        $MissingBySecret[$s].Add($r)
      }
    }
  }

  foreach ($s in $RequiredSecrets) {
    $targetsMissing = $MissingBySecret[$s]
    if ($targetsMissing.Count -eq 0) {
      Write-Host "[secrets] $s already configured on all target repo(s)." -ForegroundColor Green
      continue
    }
    $repoJoined = $targetsMissing -join ', '
    $sec = Read-Host -Prompt "Enter $s for [$repoJoined] (leave blank to skip)" -AsSecureString
    $plain = ConvertFrom-SecureToPlain $sec
    try {
      if ([string]::IsNullOrWhiteSpace($plain)) {
        Write-Warning "Skipped setting $s."
        continue
      }
      foreach ($targetRepo in $targetsMissing) {
        $plain | & gh secret set $s --repo $targetRepo
        if ($LASTEXITCODE -ne 0) {
          throw "Failed to set secret $s on $targetRepo"
        }
        Write-Host "[secrets] Set $s on $targetRepo" -ForegroundColor Cyan
      }
    } finally {
      $plain = $null
    }
  }
}

if ($Phase -eq 'secrets-only') {
  Write-Host "[secrets] Completed secret registration across $($RepoList.Count) repository(ies)." -ForegroundColor Green
  exit 0
}

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RolloutMjs = Join-Path $ScriptDir 'rollout-repo.mjs'

$NodeArgs = @(
  $RolloutMjs,
  '--repos', ($RepoList -join ','),
  '--phase', $Phase,
  '--tier', $Tier,
  '--verify-layer', $VerifyLayer,
  '--max-targets', [string]$MaxTargets
)
if ($Runtime) { $NodeArgs += @('--runtime', $Runtime) }
if ($Focus) { $NodeArgs += @('--focus', $Focus) }
if ($Flagless) { $NodeArgs += '--flagless' }
if ($MigrateFromRepo) { $NodeArgs += '--migrate-from-repo' }
if ($OverwriteConfig) { $NodeArgs += '--overwrite-config' }
if ($NoStagger) { $NodeArgs += '--no-stagger' }
if ($NoRuleset) { $NodeArgs += '--no-ruleset' }
if ($NoWaitChecks) { $NodeArgs += '--no-wait-checks' }
if ($NoAutoMerge) { $NodeArgs += '--no-auto-merge' }
if ($PrivateEngine) { $NodeArgs += '--private-engine' }
if ($DryRun) { $NodeArgs += '--dry-run' }

& node @NodeArgs
exit $LASTEXITCODE
