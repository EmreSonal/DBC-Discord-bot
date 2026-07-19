[CmdletBinding()]
param([switch]$Force)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT -or
    -not [Environment]::Is64BitOperatingSystem) {
    throw 'This setup script requires 64-bit Windows.'
}

[Net.ServicePointManager]::SecurityProtocol =
    [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$tools = Join-Path $root '.tools'
$bin = Join-Path $tools 'bin'
$stage = Join-Path $tools '.setup'
$expectedStage = [IO.Path]::GetFullPath((Join-Path $tools '.setup'))
$downloadHeaders = @{ 'User-Agent' = 'death-by-bot-tool-setup' }
$headers = @{
    Accept = 'application/vnd.github+json'
    'User-Agent' = $downloadHeaders['User-Agent']
    'X-GitHub-Api-Version' = '2022-11-28'
}

function Clear-Stage {
    if (-not [String]::Equals(
        [IO.Path]::GetFullPath($stage),
        $expectedStage,
        [StringComparison]::OrdinalIgnoreCase
    )) {
        throw 'Refusing to clean an unexpected staging path.'
    }
    if (Test-Path -LiteralPath $stage) {
        Remove-Item -LiteralPath $stage -Recurse -Force
    }
}

function Get-LatestRelease([string]$Repository) {
    $uri = "https://api.github.com/repos/$Repository/releases/latest"
    $release = Invoke-RestMethod -Uri $uri -Headers $headers -UseBasicParsing
    if ($release.draft -or $release.prerelease) {
        throw "GitHub returned a non-stable release for $Repository."
    }
    $release
}

function Get-AssetUrl($Release, [string]$Name) {
    $assets = @($Release.assets | Where-Object { $_.name -ceq $Name })
    if ($assets.Count -ne 1) {
        throw "Release asset not found: $Name"
    }
    $uri = [Uri]$assets[0].browser_download_url
    if ($uri.Scheme -ne 'https' -or $uri.Host -ne 'github.com') {
        throw "Untrusted release asset URL for $Name."
    }
    $uri.AbsoluteUri
}

function Save-Asset([string]$Url, [string]$Path) {
    $uri = [Uri]$Url
    if ($uri.Scheme -ne 'https') {
        throw "Refusing non-HTTPS download: $Url"
    }
    Invoke-WebRequest -Uri $Url -OutFile $Path `
        -Headers $downloadHeaders -UseBasicParsing
}

function Get-ExpectedHash([string]$ChecksumFile, [string]$Name) {
    foreach ($line in [IO.File]::ReadLines($ChecksumFile)) {
        if ($line -match '^\s*([0-9a-fA-F]{64})\s*$') {
            return $matches[1]
        }
        $match = [regex]::Match(
            $line,
            '^\s*([0-9a-fA-F]{64})\s+\*?(.+?)\s*$'
        )
        if ($match.Success -and
            [IO.Path]::GetFileName($match.Groups[2].Value) -ieq $Name) {
            return $match.Groups[1].Value
        }
    }
    throw "No published SHA-256 checksum found for $Name."
}

function Assert-Checksum(
    [string]$Path,
    [string]$ChecksumFile,
    [string]$Name
) {
    $expected = Get-ExpectedHash $ChecksumFile $Name
    $actual = (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash
    if ($actual -ine $expected) {
        throw "SHA-256 verification failed for $Name."
    }
}

function Expand-Executable(
    [string]$ArchivePath,
    [string]$Name,
    [string]$Destination
) {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive = [IO.Compression.ZipFile]::OpenRead($ArchivePath)
    try {
        $entries = @($archive.Entries | Where-Object { $_.Name -ieq $Name })
        if ($entries.Count -ne 1) {
            throw "Expected one $Name in the FFmpeg archive."
        }
        $input = $entries[0].Open()
        $output = [IO.File]::Create($Destination)
        try {
            $input.CopyTo($output)
        } finally {
            $output.Dispose()
            $input.Dispose()
        }
    } finally {
        $archive.Dispose()
    }
}

function Invoke-Tool(
    [string]$Path,
    [string]$Arguments
) {
    $info = New-Object Diagnostics.ProcessStartInfo
    $info.FileName = $Path
    $info.Arguments = $Arguments
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true

    $process = New-Object Diagnostics.Process
    $process.StartInfo = $info
    try {
        if (-not $process.Start()) {
            throw "Could not start $Path."
        }
        $stdout = $process.StandardOutput.ReadToEndAsync()
        $stderr = $process.StandardError.ReadToEndAsync()
        if (-not $process.WaitForExit(30000)) {
            $process.Kill()
            throw "$([IO.Path]::GetFileName($Path)) validation timed out."
        }
        $process.WaitForExit()
        $output = $stdout.Result + $stderr.Result
        if ($process.ExitCode -ne 0) {
            $detail = ($output.Trim() -replace '\s+', ' ')
            if ($detail.Length -gt 300) {
                $detail = $detail.Substring(0, 300)
            }
            throw "$([IO.Path]::GetFileName($Path)) failed: $detail"
        }
        $output
    } finally {
        $process.Dispose()
    }
}

function Assert-Toolchain([string]$Directory) {
    $ytDlp = Join-Path $Directory 'yt-dlp.exe'
    $ffmpeg = Join-Path $Directory 'ffmpeg.exe'
    $ffprobe = Join-Path $Directory 'ffprobe.exe'
    foreach ($path in @($ytDlp, $ffmpeg, $ffprobe)) {
        if (-not (Test-Path -LiteralPath $path -PathType Leaf)) {
            throw "Missing tool: $path"
        }
    }

    $ytOutput = Invoke-Tool $ytDlp '--version'
    $ffmpegOutput = Invoke-Tool $ffmpeg '-version'
    $ffprobeOutput = Invoke-Tool $ffprobe '-version'
    $ytVersion = (($ytOutput -split '\r?\n')[0]).Trim()
    $ffmpegVersion = (($ffmpegOutput -split '\r?\n')[0]).Trim()
    $ffprobeVersion = (($ffprobeOutput -split '\r?\n')[0]).Trim()
    $filters = Invoke-Tool $ffmpeg '-hide_banner -filters'
    foreach ($filter in @('drawtext', 'palettegen', 'paletteuse')) {
        if ($filters -notmatch "\b$([regex]::Escape($filter))\b") {
            throw "FFmpeg is missing the $filter filter."
        }
    }

    [pscustomobject]@{
        YtDlp = $ytVersion
        FFmpeg = $ffmpegVersion
        FFprobe = $ffprobeVersion
    }
}

$oldProgress = $ProgressPreference
$ProgressPreference = 'SilentlyContinue'
New-Item -ItemType Directory -Path $tools -Force | Out-Null
Clear-Stage

try {
    if (-not $Force) {
        try {
            $current = Assert-Toolchain $bin
            Write-Host "Tools ready: $($current.YtDlp)"
            Write-Host $current.FFmpeg
            Write-Host $current.FFprobe
            return
        } catch {
            Write-Host 'Installing missing or invalid media tools...'
        }
    } else {
        Write-Host 'Refreshing media tools...'
    }

    New-Item -ItemType Directory -Path $stage -Force | Out-Null
    $stageBin = Join-Path $stage 'bin'
    New-Item -ItemType Directory -Path $stageBin | Out-Null

    $ytRelease = Get-LatestRelease 'yt-dlp/yt-dlp-nightly-builds'
    $ytExe = Join-Path $stageBin 'yt-dlp.exe'
    $ytSums = Join-Path $stage 'SHA2-256SUMS'
    Save-Asset (Get-AssetUrl $ytRelease 'yt-dlp.exe') $ytExe
    Save-Asset (Get-AssetUrl $ytRelease 'SHA2-256SUMS') $ytSums
    Assert-Checksum $ytExe $ytSums 'yt-dlp.exe'

    $ffRelease = Get-LatestRelease 'BtbN/FFmpeg-Builds'
    $ffName = 'ffmpeg-master-latest-win64-gpl.zip'
    $ffArchive = Join-Path $stage $ffName
    $ffSums = Join-Path $stage 'checksums.sha256'
    Save-Asset (Get-AssetUrl $ffRelease $ffName) $ffArchive
    Save-Asset (Get-AssetUrl $ffRelease 'checksums.sha256') $ffSums
    Assert-Checksum $ffArchive $ffSums $ffName
    Expand-Executable $ffArchive 'ffmpeg.exe' (Join-Path $stageBin 'ffmpeg.exe')
    Expand-Executable $ffArchive 'ffprobe.exe' (Join-Path $stageBin 'ffprobe.exe')

    $null = Assert-Toolchain $stageBin
    New-Item -ItemType Directory -Path $bin -Force | Out-Null
    foreach ($name in @('yt-dlp.exe', 'ffmpeg.exe', 'ffprobe.exe')) {
        Copy-Item -LiteralPath (Join-Path $stageBin $name) `
            -Destination (Join-Path $bin $name) -Force
    }

    $installed = Assert-Toolchain $bin
    Write-Host "Installed yt-dlp $($installed.YtDlp)"
    Write-Host $installed.FFmpeg
    Write-Host $installed.FFprobe
    Write-Host "Tools directory: $bin"
} finally {
    Clear-Stage
    $ProgressPreference = $oldProgress
}
