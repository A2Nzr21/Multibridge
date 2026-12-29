param([string]$Exe = "$PSScriptRoot\..\ard-multibridge.exe")
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
# Windows PowerShell can omit the WinForms UIA proxies, reporting ordinary buttons as panes.
Add-Type -AssemblyName UIAutomationClientsideProviders
[void][Windows.Automation.AutomationElement]::RootElement
[Windows.Automation.ClientSettings]::RegisterClientSideProviderAssembly([Reflection.AssemblyName]::new('UIAutomationClientsideProviders, Version=4.0.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35'))
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class FrameTest {
    [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hwnd, int cmd);
    [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hwnd, int msg, IntPtr w, IntPtr l);
}
'@
function Press-Control($Name) {
    $match = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty,$Name)
    $btn = $root.FindFirst([Windows.Automation.TreeScope]::Children,$match)
    if (!$btn -or $btn.Current.BoundingRectangle.Left -ge $root.Current.BoundingRectangle.Left + $root.Current.BoundingRectangle.Width / 2) { throw "Missing left-side $Name control" }
    $btn.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
}
function Wait-State($Check) {
    $end = (Get-Date).AddSeconds(4)
    while (!(& $Check)) {
        if ((Get-Date) -gt $end) { throw "Window state failed: $Check" }
        Start-Sleep -Milliseconds 40
    }
}
$bytes = [IO.File]::ReadAllBytes((Resolve-Path $Exe))
$pe = [BitConverter]::ToInt32($bytes,60)
if ([BitConverter]::ToUInt16($bytes,$pe+92) -ne 2) { throw 'Expected a GUI executable' }
$app = Start-Process -FilePath $Exe -PassThru
try {
    $deadline = (Get-Date).AddSeconds(40)
    do {
        Start-Sleep -Milliseconds 300
        $children = Get-CimInstance Win32_Process -Filter "ParentProcessId=$($app.Id)"
        $node = $children | Where-Object Name -eq 'node.exe'
        $view = $children | Where-Object Name -eq 'msedgewebview2.exe'
        if ($children.Name -contains 'cmd.exe') { throw 'Unexpected console' }
        if ($app.HasExited -or (Get-Date) -gt $deadline) { throw 'WebView2 did not start' }
    } until ($node -and $view -and $app.MainWindowHandle)
    $hwnd = $app.MainWindowHandle
    $root = [Windows.Automation.AutomationElement]::FromHandle($hwnd)
    Press-Control 'Maximize'
    Wait-State { [FrameTest]::IsZoomed($hwnd) }
    Press-Control 'Restore'
    Wait-State { ![FrameTest]::IsZoomed($hwnd) }
    Press-Control 'Minimize'
    Wait-State { [FrameTest]::IsIconic($hwnd) }
    [FrameTest]::ShowWindow($hwnd,9) | Out-Null
    Wait-State { ![FrameTest]::IsIconic($hwnd) }
    $rect = $root.Current.BoundingRectangle
    $pt = ([int]($rect.Top+18) -shl 16) -bor ([int]($rect.Left+$rect.Width/2) -band 65535)
    if ([FrameTest]::SendMessage($hwnd,132,[IntPtr]::Zero,[IntPtr]$pt).ToInt32() -ne 2) { throw 'Caption drag hit test failed' }
    $corner = ([int]($rect.Bottom-3) -shl 16) -bor ([int]($rect.Right-3) -band 65535)
    if ([FrameTest]::SendMessage($hwnd,132,[IntPtr]::Zero,[IntPtr]$corner).ToInt32() -ne 17) { throw 'Resize hit test failed' }
    [FrameTest]::SendMessage($hwnd,163,[IntPtr]2,[IntPtr]$pt) | Out-Null
    Wait-State { [FrameTest]::IsZoomed($hwnd) }
    Press-Control 'Restore'
    Wait-State { ![FrameTest]::IsZoomed($hwnd) }
    Write-Output 'PASS: left window controls, caption and resize hit tests, double-click and restore'
    $port = (Get-NetTCPConnection -OwningProcess $node.ProcessId -State Listen -LocalAddress 127.0.0.1).LocalPort
    $url = "http://127.0.0.1:$port"
    if ((Invoke-WebRequest -UseBasicParsing $url).Content -notmatch 'data-mode="host"') { throw 'Panel missing' }
    $body = @{mode='host';bridgeId=[guid]::NewGuid().ToString();secret=[guid]::NewGuid().ToString();ports='tcp:49172'} | ConvertTo-Json
    Invoke-RestMethod "$url/api/start" -Method Post -Body $body -ContentType 'application/json' | Out-Null
    $bridge = Get-CimInstance Win32_Process -Filter "ParentProcessId=$($node.ProcessId) AND Name='node.exe'"
    if (!$bridge) { throw 'Bridge did not start' }
    Press-Control 'Close'
    if (!$app.WaitForExit(8000)) { throw 'Window did not close' }
    Start-Sleep -Milliseconds 500
    if (Get-Process -Id $node.ProcessId,$bridge.ProcessId -ErrorAction SilentlyContinue) { throw 'Orphan Node process' }
    Write-Output 'PASS: GUI subsystem, WebView2, Host, close and process cleanup'
} finally { if (!$app.HasExited) { $app.Kill() } }
