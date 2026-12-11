param([int]$LauncherProcessId,[int]$DebugPort)
$ErrorActionPreference = 'Stop'
$product = Get-Process -Id $LauncherProcessId -ErrorAction SilentlyContinue
$runner = (Get-Process -Id $PID).SessionId
$webViews = @(Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe' AND SessionId=$runner")
$edgeFolder = Join-Path ${env:ProgramFiles(x86)} 'Microsoft/EdgeWebView/Application'
$runtimes = @(Get-ChildItem -LiteralPath $edgeFolder -Directory -ErrorAction SilentlyContinue |
    Where-Object Name -Match '^\d+\.\d+\.\d+\.\d+$' | Select-Object -ExpandProperty Name)
$port = Get-NetTCPConnection -LocalPort $DebugPort -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
[pscustomobject]@{
    launcherRunning = [bool]$product
    launcherSession = $product.SessionId
    launcherResponding = $product.Responding
    mainWindow = [bool]($product.MainWindowHandle -ne 0)
    windowTitle = $product.MainWindowTitle
    edgeRuntime = $runtimes
    webViewProcesses = $webViews.Count
    webViewWithDebugPort = @($webViews | Where-Object CommandLine -Match "--remote-debugging-port=$DebugPort(?:\s|$)").Count
    debugListener = [bool]$port
} | ConvertTo-Json -Compress
