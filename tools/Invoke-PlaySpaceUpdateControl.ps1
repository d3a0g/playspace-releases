param(
    [Parameter(Mandatory)][string]$LauncherPath,
    [Parameter(Mandatory)][ValidateSet('find','invoke','locate','close')][string]$Action,
    [string]$Label,
    [int]$LauncherProcessId,
    [int]$TimeoutSeconds = 20
)
$ErrorActionPreference = 'Stop'
if ($Action -eq 'close' -and (!$LauncherProcessId -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:GITHUB_ACTIONS -ne 'true')) {
    throw 'Close is restricted to the test process on a disposable runner.'
}
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$timer = [Diagnostics.Stopwatch]::StartNew()
do {
    if ($LauncherProcessId) {
        $processes = @(Get-Process -Id $LauncherProcessId -ErrorAction SilentlyContinue)
    } else {
        $processes = @(Get-Process -Name LauncherPlaySpace -ErrorAction SilentlyContinue)
    }
    foreach ($process in $processes) {
        if ($process.Path -ne $LauncherPath -or $process.MainWindowHandle -eq 0) { continue }
        if ($Action -eq 'locate') { Write-Output $process.Id; return }
        if ($Action -eq 'close') {
            if (!$process.CloseMainWindow() -or !$process.WaitForExit(15000)) { throw 'Test launcher did not close normally.' }
            return
        }
        try {
            $window = [Windows.Automation.AutomationElement]::FromHandle($process.MainWindowHandle)
            $condition = [Windows.Automation.Condition]::TrueCondition
            if ($Action -eq 'invoke') {
                $condition = [Windows.Automation.PropertyCondition]::new(
                    [Windows.Automation.AutomationElement]::ControlTypeProperty,
                    [Windows.Automation.ControlType]::Button)
            }
            $elements = $window.FindAll([Windows.Automation.TreeScope]::Descendants, $condition)
            foreach ($element in $elements) {
                if ($element.Current.Name -notmatch $Label) { continue }
                if ($Action -eq 'find') { Write-Output 'Found expected PlaySpace control'; return }
                if ($element.Current.IsEnabled) {
                    $pattern = $element.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern)
                    $pattern.Invoke()
                    Write-Output 'Invoked expected PlaySpace control'
                    return
                }
            }
        } catch [Windows.Automation.ElementNotAvailableException] {
            # React can replace a control between enumeration and invocation.
        }
    }
    Start-Sleep -Milliseconds 350
} while ($timer.Elapsed.TotalSeconds -lt $TimeoutSeconds)
if ($Action -eq 'find' -and $env:RUNNER_ENVIRONMENT -eq 'github-hosted' -and $env:GITHUB_ACTIONS -eq 'true') {
    $diagnostic = @($elements | ForEach-Object { $_.Current.Name } |
        Where-Object { $_ -match '^(PlaySpace|2[.]4[.]|Download|Later|Update|Check for updates)' } |
        Select-Object -First 12)
    Write-Output ("Update labels on isolated Windows: " + ($diagnostic -join ' | '))
}
throw "PlaySpace control unavailable: $Action $Label"
