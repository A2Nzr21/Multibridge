param([string]$Exe = "$PSScriptRoot\..\ard-multibridge.exe")
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class BorderProbe {
    [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h,IntPtr after,int x,int y,int w,int height,uint flags);
    [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr h,int msg,IntPtr w,IntPtr l);
    [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(long point);
    [DllImport("user32.dll")] public static extern IntPtr GetDC(IntPtr window);
    [DllImport("user32.dll")] public static extern int ReleaseDC(IntPtr window,IntPtr dc);
    [DllImport("gdi32.dll")] static extern uint GetPixel(IntPtr dc,int x,int y);
    [DllImport("dwmapi.dll")] public static extern int DwmFlush();
    [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr window,int attr,[Out] int[] rect,int size);
    public static void Check(IntPtr window,IntPtr dc,int x,int y,int dx,int dy,string label) {
        for(int i=1; i<=4; i++) {
            x+=dx; y+=dy;
            var actual = WindowFromPoint(((long)y<<32)|(uint)x);
            if(actual!=window) throw new Exception(String.Format("Covered {0} at {1},{2}: expected {3}, found {4}",label,x,y,window,actual));
            uint px = GetPixel(dc,x,y);
            if((px&255)>120 || ((px>>8)&255)>120 || ((px>>16)&255)>120)
                throw new Exception(String.Format("{0} pixel {1} was bright: #{2:X2}{3:X2}{4:X2}",label,i,px&255,(px>>8)&255,(px>>16)&255));
        }
    }
}
'@
[void][BorderProbe]::SetThreadDpiAwarenessContext([IntPtr](-4))
function Check-Frame($state, [int]$active) {
    # Send Windows' nonclient activation notification directly. This also works
    # when Windows prevents a background test from taking keyboard focus.
    [void][BorderProbe]::SendMessage($hwnd,0x86,[IntPtr]$active,[IntPtr]::Zero)
    [void][BorderProbe]::DwmFlush()
    [void][BorderProbe]::DwmFlush()
    $r=[int[]]::new(4)
    if ([BorderProbe]::DwmGetWindowAttribute($hwnd,9,$r,16) -ne 0) {throw 'Missing window bounds'}
    $x=[int](($r[0]+$r[2])/2)
    $y=[int](($r[1]+$r[3])/2)
    $dc=[BorderProbe]::GetDC([IntPtr]::Zero)
    try {
        [BorderProbe]::Check($hwnd,$dc,$x,$r[1],0,1,"$state top")
        [BorderProbe]::Check($hwnd,$dc,$x,$r[3]-1,0,-1,"$state bottom")
        [BorderProbe]::Check($hwnd,$dc,$r[0],$y,1,0,"$state left")
        [BorderProbe]::Check($hwnd,$dc,$r[2]-1,$y,-1,0,"$state right")
    } finally { [void][BorderProbe]::ReleaseDC([IntPtr]::Zero,$dc) }
    Write-Output "PASS: $state frame stayed dark on all four edges"
}
$profileDir=Join-Path ([IO.Path]::GetTempPath()) ('mb-frame-'+[guid]::NewGuid())
$env:WEBVIEW2_USER_DATA_FOLDER=$profileDir
$app = Start-Process -FilePath $Exe -PassThru
try {
    $limit=(Get-Date).AddSeconds(30)
    do {
        Start-Sleep -Milliseconds 150
        $app.Refresh()
        if ($app.HasExited -or (Get-Date) -gt $limit) {throw 'Missing MultiBridge window'}
    } until ($app.MainWindowHandle -ne [IntPtr]::Zero -and (Get-CimInstance Win32_Process -Filter "ParentProcessId=$($app.Id) AND Name='msedgewebview2.exe'"))
    $hwnd=$app.MainWindowHandle
    if (![BorderProbe]::SetWindowPos($hwnd,[IntPtr](-1),0,0,0,0,19)) {throw 'Cannot expose test frame'}
    Check-Frame 'Inactive' 0
    Check-Frame 'Reactivated' 1
    Check-Frame 'Inactive again' 0
} finally {
    if (!$app.HasExited) {
        [void]$app.CloseMainWindow()
        if (!$app.WaitForExit(6000)) {$app.Kill()}
    }
    if (Test-Path $profileDir) {Remove-Item -LiteralPath $profileDir -Recurse -Force -ErrorAction SilentlyContinue}
}
