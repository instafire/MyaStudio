param(
    [switch]$Detach
)

$ErrorActionPreference = "Stop"

$ProjectRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $ProjectRoot

$StudioPort = if ($env:PORT) { $env:PORT } else { "3000" }
$FeedPort = if ($env:FEED_PORT) { $env:FEED_PORT } else { "3001" }

$PathNode = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
$PortableNode = Join-Path $ProjectRoot ".tools\node-v22.17.0-win-x64\node.exe"
$Candidates = @(
    if ($PathNode) {
        @{ Name = "Node on PATH"; Path = $PathNode.Source }
    }
    @{ Name = "System Node"; Path = "C:\Program Files\nodejs\node.exe" },
    @{ Name = "System Node (x86)"; Path = "C:\Program Files (x86)\nodejs\node.exe" },
    @{ Name = "Portable Node (project)"; Path = $PortableNode }
) | Where-Object { Test-Path $_.Path }

function New-ProcessInfo {
    param(
        [hashtable]$Runtime,
        [string]$Arguments,
        [bool]$RedirectOutput = $true
    )

    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $Runtime.Path
    $psi.Arguments = $Arguments
    $psi.WorkingDirectory = $ProjectRoot
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $false
    $psi.RedirectStandardOutput = $RedirectOutput
    $psi.RedirectStandardError = $RedirectOutput

    return $psi
}

function Test-Runtime {
    param([hashtable]$Runtime)

    $psi = New-ProcessInfo -Runtime $Runtime -Arguments '-e "const [major,minor]=process.versions.node.split(''.'').map(Number); if(major>22 || (major===22 && minor>=9)) console.log(''RUNTIME_OK'')"'
    $proc = New-Object System.Diagnostics.Process
    $proc.StartInfo = $psi
    $null = $proc.Start()
    $stdout = $proc.StandardOutput.ReadToEnd()
    $stderr = $proc.StandardError.ReadToEnd()
    $proc.WaitForExit()

    return @{
        Runtime = $Runtime
        Success = ($proc.ExitCode -eq 0 -and $stdout -match "RUNTIME_OK")
        ExitCode = $proc.ExitCode
        Stdout = $stdout.Trim()
        Stderr = $stderr.Trim()
    }
}

function Start-Server {
    param([hashtable]$Runtime)

    if ($Detach) {
        $outLog = Join-Path $ProjectRoot ".mya-server.out.log"
        $errLog = Join-Path $ProjectRoot ".mya-server.err.log"
        if (Test-Path $outLog) { Remove-Item $outLog -Force }
        if (Test-Path $errLog) { Remove-Item $errLog -Force }

        $proc = Start-Process `
            -FilePath $Runtime.Path `
            -ArgumentList "server.js" `
            -WorkingDirectory $ProjectRoot `
            -RedirectStandardOutput $outLog `
            -RedirectStandardError $errLog `
            -WindowStyle Hidden `
            -PassThru

        Set-Content -Path (Join-Path $ProjectRoot ".mya-server.pid") -Value $proc.Id
        Start-Sleep -Seconds 3

        if ($proc.HasExited) {
            throw "Server exited immediately. See .mya-server.out.log and .mya-server.err.log."
        }

        Write-Host "MyaStudio started with $($Runtime.Name)."
        Write-Host "Studio: http://127.0.0.1:$StudioPort"
        Write-Host "Feed:   http://127.0.0.1:$FeedPort"
        return
    }

    $psi = New-ProcessInfo -Runtime $Runtime -Arguments "server.js" -RedirectOutput:$false
    $proc = [System.Diagnostics.Process]::Start($psi)
    if (-not $proc) {
        throw "Failed to start server with $($Runtime.Name)."
    }
}

if (-not $Candidates) {
    throw "Install Node.js 22.9 or newer, then run npm ci in this directory."
}

$healthyRuntimes = @(
foreach ($candidate in $Candidates) {
    $result = Test-Runtime -Runtime $candidate
    if ($result.Success) {
        $candidate
        break
    }
}
)

if (-not $healthyRuntimes) {
    throw "MyaStudio requires Node.js 22.9 or newer. Check node --version."
}

Start-Server -Runtime $healthyRuntimes[0]
