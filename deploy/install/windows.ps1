#requires -Version 7.0
<#
.SYNOPSIS
Sets a Windows machine up for NOTREcode from one short line, with nothing to paste and no key to type.

.DESCRIPTION
`irm <release>/cli/windows.ps1 | iex` runs this script. It checks Windows, asks to be elevated, enables WSL 2 with an
Ubuntu distro, installs the OpenSSH server so a Mac or another machine can reach this one, writes the authorised key
(the one-line `-Key` gets a full public key or a short code), installs `notre` inside WSL with the same `install.sh` a Mac
or a Linux box uses, and says what is left (a reboot, one command).

`-DryRun` prints every step and changes nothing. It runs on any machine, which is what `deploy/test/windows-install.test.ts`
reads; a real run refuses a machine that is not Windows instead of half-applying a plan to it.

Re-running is the repair path: a step whose result is already there is skipped and says so.
#>
[CmdletBinding()]
param(
    # Print every step, run none. Works on any machine, so the plan can be read before it is pasted on the machine.
    [switch] $DryRun,

    # This message.
    [switch] $Help,

    # The public key a Mac or another machine will connect with: a full `ssh-ed25519 AAAA… you@laptop` line, or a short
    # code looked up at `<ReleaseBaseUrl>/windows/keys/<code>.pub`.
    [string] $Key = '',

    # The WSL distribution to install and to run `notre` in.
    [string] $Distro = 'Ubuntu',

    # Where the release is served: the same bucket `cli/install.sh` comes from. `NOTRECODE_RELEASE_BASE_URL` wins.
    [string] $ReleaseBaseUrl = 'https://pub-03b1bc87d4bf4953be2823797a4755e0.r2.dev',

    # Where this script is served from, so an unelevated run can relaunch itself elevated with the same line.
    [string] $SourceUrl = 'https://pub-03b1bc87d4bf4953be2823797a4755e0.r2.dev/cli/windows.ps1',

    # Do not install the OpenSSH server (and its key): a machine reached only from its own keyboard.
    [switch] $NoSshd,

    # Do not install `notre` inside WSL: a machine that only needs WSL and the SSH server.
    [switch] $NoNotrecode
)

$ErrorActionPreference = 'Stop'
$program = 'notre windows setup'

if (-not [string]::IsNullOrWhiteSpace($env:NOTRECODE_RELEASE_BASE_URL)) {
    $ReleaseBaseUrl = $env:NOTRECODE_RELEASE_BASE_URL
}
$base = $ReleaseBaseUrl.TrimEnd('/')
$keysBase = "$base/windows/keys/"
$installUrl = "$base/cli/install.sh"

function Write-Line {
    param([string] $Text)
    Write-Host $Text
}

function Write-Problem {
    param([string] $Text, [string] $Hint)
    [Console]::Error.WriteLine("${program}: $Text")
    if (-not [string]::IsNullOrWhiteSpace($Hint)) {
        [Console]::Error.WriteLine("  next: $Hint")
    }
    exit 1
}

if ($Help) {
    Write-Line @"
Sets a Windows machine up for notrecode: WSL, an Ubuntu distro, the OpenSSH server, an authorised key, notre inside WSL.

  irm <release>/cli/windows.ps1 | iex                    # the setup, in an elevated PowerShell
  `$s = irm <release>/cli/windows.ps1; & ([scriptblock]::Create(`$s)) -DryRun   # print every step, change nothing

Options:
  -DryRun               print every step, run none (works on any machine)
  -Key <key|code>       the public key this machine accepts: an ssh-ed25519 line, or a short code at
                        ${keysBase}<code>.pub
  -Distro <name>        the WSL distribution (default Ubuntu)
  -ReleaseBaseUrl <url> where the release is served (default $base, NOTRECODE_RELEASE_BASE_URL wins)
  -SourceUrl <url>      where this script is served, for the elevated relaunch (default $SourceUrl)
  -NoSshd               skip the OpenSSH server and its key
  -NoNotrecode            skip installing notre inside WSL
  -Help                 this message

Re-running is the repair path: a step whose result is already there is skipped.
"@
    exit 0
}

$keyIsCode = $false
$keyDetail = 'no key passed, so password logins stay the only way in: pass -Key with an ''ssh-ed25519 AAAA... you@laptop'' line, or with a short code that resolves at ' + $keysBase
if (-not [string]::IsNullOrWhiteSpace($Key)) {
    if ($Key -match '^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp256|sk-ssh-ed25519@openssh\.com) AAAA') {
        $keyType = ($Key -split '\s+')[0]
        $keyDetail = "$keyType key passed to -Key goes into %ProgramData%\ssh\administrators_authorized_keys, readable by Administrators and SYSTEM only"
    }
    elseif ($Key -match '^[A-Za-z0-9]{4,32}$') {
        $keyIsCode = $true
        $keyDetail = "resolves the short code $Key at ${keysBase}${Key}.pub and writes that key into %ProgramData%\ssh\administrators_authorized_keys, readable by Administrators and SYSTEM only"
    }
    else {
        Write-Problem "-Key is neither an ssh-ed25519 line nor a short code: paste the whole public key (ssh-ed25519 AAAA... you@laptop) or the code the other machine printed" "read the key with: cat ~/.ssh/id_ed25519.pub, then run the same line with -Key '<that line>'"
    }
}

# The cmdlets and commands the steps use, each one answering "is this already done" without changing anything.
function Test-WindowsFeature {
    param([string] $Name)
    try {
        return (Get-WindowsOptionalFeature -Online -FeatureName $Name).State -eq 'Enabled'
    }
    catch {
        return $false
    }
}

function Get-WslDistros {
    try {
        return @(& wsl.exe -l -q 2>$null | ForEach-Object { $_.Trim() } | Where-Object { $_ })
    }
    catch {
        return @()
    }
}

function Test-NotrecodeInsideWsl {
    try {
        $null = & wsl.exe -d $Distro -- sh -lc 'test -x "$HOME/.local/bin/notre"'
        return $LASTEXITCODE -eq 0
    }
    catch {
        return $false
    }
}

function Get-AuthorizedKeysPath {
    return "$env:ProgramData\ssh\administrators_authorized_keys"
}

# The key itself: the line passed to -Key, or the one the short code names. The key is public, and it is still never
# printed: a log or a terminal recording of a setup is not the place to keep someone's authorised key.
function Get-AuthorizedKey {
    if (-not $keyIsCode) {
        return $Key.Trim()
    }
    $url = "${keysBase}${Key}.pub"
    $fetched = (Invoke-WebRequest -UseBasicParsing -Uri $url).Content.Trim()
    if ($fetched -notmatch '^ssh-') {
        throw "$url did not answer with an OpenSSH public key: the code is wrong or nothing was published for it. Pass the key itself instead: -Key 'ssh-ed25519 AAAA... you@laptop'"
    }
    return $fetched
}

function Test-AuthorizedKey {
    if ([string]::IsNullOrWhiteSpace($Key)) {
        return $false
    }
    $path = Get-AuthorizedKeysPath
    if (-not (Test-Path $path)) {
        return $false
    }
    $blob = ((Get-AuthorizedKey) -split '\s+')[1]
    $lines = (Get-Content -Raw $path) -split "`n" | Where-Object { $_.Trim() }
    foreach ($line in $lines) {
        if ((($line -split '\s+')[1]) -eq $blob) {
            return $true
        }
    }
    return $false
}

function Write-AuthorizedKey {
    if ([string]::IsNullOrWhiteSpace($Key)) {
        Write-Line "  no key given: password logins stay the only way in. When the other machine's key is at hand: -Key 'ssh-ed25519 AAAA... you@laptop'"
        return
    }
    $path = Get-AuthorizedKeysPath
    $directory = Split-Path -Parent $path
    if (-not (Test-Path $directory)) {
        $null = New-Item -ItemType Directory -Path $directory -Force
    }
    Add-Content -Path $path -Value (Get-AuthorizedKey) -Encoding utf8
    # sshd ignores this file when any group or other permission is granted: Administrators (S-1-5-32-544) and SYSTEM
    # (S-1-5-18) own it, inherited rights removed. The well-known SIDs keep it readable on a non-English Windows.
    $null = icacls.exe $path /inheritance:r /grant '*S-1-5-32-544:F' /grant '*S-1-5-18:F'
}

$script:rebootNeeded = $false
$plan = [System.Collections.Generic.List[object]]::new()

function Add-Step {
    param([string] $Name, [string] $Detail, [scriptblock] $Action, [scriptblock] $Check)
    $plan.Add([pscustomobject]@{ Name = $Name; Detail = $Detail; Action = $Action; Check = $Check })
}

# The plan is data first: a dry run prints it without touching any of the Windows only cmdlets below.
Add-Step 'windows-build' `
    -Detail 'Windows 10 build 19041 or newer, because WSL 2 refuses to start on anything older' `
    -Check { [Environment]::OSVersion.Version.Build -ge 19041 } `
    -Action { if ([Environment]::OSVersion.Version.Build -lt 19041) { throw "this Windows build is $([Environment]::OSVersion.Version.Build); WSL 2 needs 19041 or newer: run Windows Update first" } }

Add-Step 'elevation' `
    -Detail "an elevated PowerShell, because the Windows features and the OpenSSH capability need it: Start-Process pwsh -Verb RunAs -ArgumentList '-NoProfile','-Command','irm $SourceUrl | iex'" `
    -Check {
        $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
        [Security.Principal.WindowsPrincipal]::new($identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    } `
    -Action {
        Write-Problem 'this needs an elevated PowerShell: the WSL features, the OpenSSH capability, the firewall rule and %ProgramData% are all administrator-only' "open Windows Terminal as Administrator (right-click the Start button, 'Terminal (Admin)'), then run the same line: irm $SourceUrl | iex"
    }

Add-Step 'wsl-feature' `
    -Detail 'dism /online /enable-feature /featurename:Microsoft-Windows-Subsystem-Linux /all /norestart' `
    -Check { Test-WindowsFeature 'Microsoft-Windows-Subsystem-Linux' } `
    -Action {
        $null = dism.exe /online /enable-feature /featurename:Microsoft-Windows-Subsystem-Linux /all /norestart
        $script:rebootNeeded = $true
    }

Add-Step 'vm-feature' `
    -Detail 'dism /online /enable-feature /featurename:VirtualMachinePlatform /all /norestart' `
    -Check { Test-WindowsFeature 'VirtualMachinePlatform' } `
    -Action {
        $null = dism.exe /online /enable-feature /featurename:VirtualMachinePlatform /all /norestart
        $script:rebootNeeded = $true
    }

Add-Step 'wsl-update' `
    -Detail 'wsl --update --web-download' `
    -Check { (Test-Path "$env:SystemRoot\System32\wsl.exe") } `
    -Action { $null = & wsl.exe --update --web-download }

Add-Step 'distro' `
    -Detail "wsl --install -d $Distro --no-launch --web-download, then wsl --set-default-version 2" `
    -Check { (Get-WslDistros) -contains $Distro } `
    -Action {
        $null = & wsl.exe --install -d $Distro --no-launch --web-download
        $null = & wsl.exe --set-default-version 2
    }

if (-not $NoSshd) {
    Add-Step 'sshd-capability' `
        -Detail 'Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0' `
        -Check { (Get-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0).State -eq 'Installed' } `
        -Action { $null = Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0 }

    Add-Step 'sshd-service' `
        -Detail 'Set-Service -Name sshd -StartupType Automatic; Start-Service sshd' `
        -Check { (Get-Service sshd -ErrorAction SilentlyContinue).Status -eq 'Running' } `
        -Action {
            Set-Service -Name sshd -StartupType Automatic
            Start-Service sshd
        }

    Add-Step 'sshd-firewall' `
        -Detail "New-NetFirewallRule -Name notrecode-sshd -DisplayName 'notrecode OpenSSH' -Direction Inbound -Protocol TCP -LocalPort 22 -Action Allow" `
        -Check { $null -ne (Get-NetFirewallRule -Name notrecode-sshd -ErrorAction SilentlyContinue) } `
        -Action {
            $null = New-NetFirewallRule -Name notrecode-sshd -DisplayName 'notrecode OpenSSH' -Direction Inbound -Protocol TCP -LocalPort 22 -Action Allow
        }

    Add-Step 'authorized-key' `
        -Detail $keyDetail `
        -Check { Test-AuthorizedKey } `
        -Action { Write-AuthorizedKey }
}

if (-not $NoNotrecode) {
    # The installer inside WSL reads the binaries from the same release this script came from: without the variable it
    # falls back to the public bucket, and a mirror or test bucket would only serve the script.
    Add-Step 'notrecode' `
        -Detail "inside WSL: wsl -d $Distro -- sh -lc 'curl -fsSL $installUrl | NOTRE_RELEASE_BASE_URL='$base' NOTRE_NO_SETUP=1 sh', then wsl -d $Distro -- ~/.local/bin/notre setup --web" `
        -Check { Test-NotrecodeInsideWsl } `
        -Action {
            $null = & wsl.exe -d $Distro -- sh -lc "curl -fsSL '$installUrl' | NOTRE_RELEASE_BASE_URL='$base' NOTRE_NO_SETUP=1 sh"
            Write-Line "  inside WSL, next: wsl -d $Distro -- ~/.local/bin/notre setup --web"
        }
}

Add-Step 'reboot' `
    -Detail 'a reboot once the two Windows features were just enabled: WSL 2 does not start before one, so the same line runs again afterwards' `
    -Check { -not $script:rebootNeeded } `
    -Action { Write-Line "  restart this machine, then run the same line again: irm $SourceUrl | iex" }

$total = $plan.Count

if ($DryRun) {
    Write-Line "${program}: dry run, $total steps, nothing is changed"
    $index = 0
    foreach ($step in $plan) {
        $index++
        Write-Line ("step {0}/{1} {2}: {3}" -f $index, $total, $step.Name, $step.Detail)
    }
    exit 0
}

if (-not $IsWindows) {
    Write-Problem "this machine is not Windows: a real run enables Windows features, starts the OpenSSH server and writes %ProgramData%\ssh" 'pass -DryRun to print the plan this machine would follow'
}

if (-not ([Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Problem 'this needs an elevated PowerShell: WSL features, the OpenSSH capability, the firewall rule and %ProgramData% are administrator-only' "open Windows Terminal as Administrator (right-click Start, 'Terminal (Admin)'), then run the same line: irm $SourceUrl | iex"
}

$index = 0
foreach ($step in $plan) {
    $index++
    if ($null -ne $step.Check -and (& $step.Check)) {
        Write-Line "skip $($step.Name): already done"
        continue
    }
    Write-Line "run  $($step.Name): $($step.Detail)"
    & $step.Action
    if ($script:rebootNeeded -and $step.Name -eq 'vm-feature') {
        Write-Line "  the two Windows features are on: restart this machine, then run the same line again (irm $SourceUrl | iex) and the rest continues"
        exit 0
    }
}

Write-Line "done: $total steps checked, nothing left to do"
