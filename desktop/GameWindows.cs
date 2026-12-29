using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

// EnumWindows enumerates top-level windows on this desktop, including minimized games.
// Resolve each visible process once. Window titles and paths never enter the panel.
sealed class GameWindows {
    delegate bool WindowCallback(IntPtr window, IntPtr param);
    [DllImport("user32.dll")] static extern bool EnumWindows(WindowCallback callback, IntPtr param);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
    [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode)]
    static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder path, ref int size);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    const uint QueryLimitedInformation = 0x1000;
    readonly Dictionary<string,string> presets = new Dictionary<string,string>(StringComparer.OrdinalIgnoreCase);

    public GameWindows(string folder) {
        try {
            foreach (string line in File.ReadLines(Path.Combine(folder,"game-windows.txt"))) {
                var pair = line.Split('=');
                if (pair.Length == 2) presets[pair[0]] = pair[1];
            }
        } catch (IOException) { presets.Clear(); }
          catch (UnauthorizedAccessException) { presets.Clear(); }
    }

    public string Snapshot() {
        var matches = new HashSet<string>();
        var seen = new HashSet<uint>();
        var path = new StringBuilder(32768);
        EnumWindows(delegate(IntPtr window, IntPtr unused) {
            if (!IsWindowVisible(window)) return true;
            uint pid;
            GetWindowThreadProcessId(window, out pid);
            if (pid == 0 || !seen.Add(pid)) return true;
            IntPtr process = OpenProcess(QueryLimitedInformation, false, pid);
            if (process == IntPtr.Zero) return true;
            try {
                int size = path.Capacity;
                if (!QueryFullProcessImageName(process, 0, path, ref size)) return true;
                string image = path.ToString();
                string id;
                if (presets.TryGetValue(image.Substring(image.LastIndexOf('\\') + 1), out id)) matches.Add(id);
            } finally { CloseHandle(process); }
            return true;
        }, IntPtr.Zero);
        return string.Join(",", matches);
    }
}
