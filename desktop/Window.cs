using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Runtime.InteropServices;
using System.Windows.Forms;

sealed class DotButton : Button {
    readonly Color color;
    readonly int index;
    bool hover;
    public DotButton(int kind, Color fill) {
        color = fill; index = kind;
        FlatStyle = FlatStyle.Flat;
        FlatAppearance.BorderSize = 0;
        SetStyle(ControlStyles.UserPaint | ControlStyles.OptimizedDoubleBuffer,true);
    }
    protected override void OnMouseEnter(EventArgs e) { base.OnMouseEnter(e); hover = true; Invalidate(); }
    protected override void OnMouseLeave(EventArgs e) { base.OnMouseLeave(e); hover = false; Invalidate(); }
    protected override void OnPaint(PaintEventArgs e) {
        var g = e.Graphics;
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.Clear(BackColor);
        g.ScaleTransform(Width/24f,Height/24f);
        using (var fill = new SolidBrush(color)) g.FillEllipse(fill,5,5,14,14);
        if (Focused && ShowFocusCues) g.DrawEllipse(Pens.White,2,2,20,20);
        if (!hover && !(Focused && ShowFocusCues)) return;
        using (var pen = new Pen(Color.FromArgb(160,0,0,0),1.5f)) {
            if (index == 0) { g.DrawLine(pen,9,9,15,15); g.DrawLine(pen,9,15,15,9); }
            else if (index == 1) g.DrawLine(pen,8,12,16,12);
            else {
                g.DrawRectangle(pen,9,9,6,6);
                if (AccessibleName == "Restore") g.DrawLine(pen,9,12,15,12);
            }
        }
    }
}

sealed class BridgeWindow : Form {
    const int WM_NCHITTEST = 0x84, WM_NCLBUTTONDBLCLK = 0xa3, HTCAPTION = 2;
    const int WM_NCCALCSIZE = 0x83, WM_NCACTIVATE = 0x86, WS_THICKFRAME = 0x40000;
    const int DWMWA_WINDOW_CORNER_PREFERENCE = 33, DWMWA_BORDER_COLOR = 34;
    [DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int value, int size);
    readonly Color edge = Color.FromArgb(73,73,82);
    readonly ToolTip hints = new ToolTip();
    readonly DotButton zoom;
    readonly float scale;
    bool regionFallback;
    int Px(int dip) { return (int)Math.Round(dip * scale); }

    public BridgeWindow() {
        using (var g = Graphics.FromHwnd(IntPtr.Zero)) scale = g.DpiX / 96f;
        Text = Application.ProductName;
        Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        StartPosition = FormStartPosition.CenterScreen;
        FormBorderStyle = FormBorderStyle.None;
        AutoScaleMode = AutoScaleMode.None;
        BackColor = Color.FromArgb(25,25,30);
        DoubleBuffered = true;
        ResizeRedraw = true;
        Rectangle work = Screen.PrimaryScreen.WorkingArea;
        MinimumSize = new Size(Math.Min(Px(350),work.Width), Math.Min(Px(400),work.Height));
        Size = new Size(Math.Min(Px(690),work.Width-24),Math.Min(Px(698),work.Height-32));
        Padding = new Padding(Px(6),Px(38),Px(6),Px(6));
        AddButton(0,"Close",Color.FromArgb(255,95,87),delegate { Close(); });
        AddButton(1,"Minimize",Color.FromArgb(254,188,46),delegate { WindowState = FormWindowState.Minimized; });
        zoom = AddButton(2,"Maximize",Color.FromArgb(40,200,64),delegate { ToggleSize(); });
    }

    DotButton AddButton(int index, string label, Color color, EventHandler clicked) {
        var button = new DotButton(index,color) {
            Name = label, Text = label, AccessibleName = label, BackColor = BackColor,
            Bounds = new Rectangle(Px(9+24*index),Px(7),Px(24),Px(24)),
            TabIndex = index, TabStop = true
        };
        button.Click += clicked;
        hints.SetToolTip(button,label);
        Controls.Add(button);
        return button;
    }

    protected override CreateParams CreateParams {
        get {
            var cp = base.CreateParams;
            cp.Style |= WS_THICKFRAME | 0x20000 | 0x10000 | 0x80000;
            return cp;
        }
    }

    protected override void OnHandleCreated(EventArgs e) {
        base.OnHandleCreated(e);
        int rounded = 2, border = ColorTranslator.ToWin32(edge);
        regionFallback = DwmSetWindowAttribute(Handle,DWMWA_WINDOW_CORNER_PREFERENCE,ref rounded,4) != 0;
        DwmSetWindowAttribute(Handle,DWMWA_BORDER_COLOR,ref border,4);
        UpdateFrame();
    }

    void ToggleSize() {
        WindowState = WindowState == FormWindowState.Maximized ? FormWindowState.Normal : FormWindowState.Maximized;
    }

    GraphicsPath RoundedBounds() {
        var path = new GraphicsPath();
        int d = Px(22), x = ClientSize.Width-1-d, y = ClientSize.Height-1-d;
        path.AddArc(0,0,d,d,180,90); path.AddArc(x,0,d,d,270,90);
        path.AddArc(x,y,d,d,0,90); path.AddArc(0,y,d,d,90,90);
        path.CloseFigure();
        return path;
    }

    void UpdateFrame() {
        if (zoom == null || WindowState == FormWindowState.Minimized) return;
        bool max = WindowState == FormWindowState.Maximized;
        string label = max ? "Restore" : "Maximize";
        if (zoom.AccessibleName != label) {
            zoom.Text = zoom.AccessibleName = label;
            hints.SetToolTip(zoom,label);
            zoom.Invalidate();
        }
        if (!regionFallback) return;
        if (max) Region = null;
        else using (var path = RoundedBounds()) Region = new Region(path);
    }

    protected override void OnResize(EventArgs e) {
        base.OnResize(e);
        UpdateFrame();
    }
    protected override void OnPaint(PaintEventArgs e) {
        base.OnPaint(e);
        if (!regionFallback || WindowState != FormWindowState.Normal) return;
        e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
        using (var path = RoundedBounds()) using (var pen = new Pen(edge)) e.Graphics.DrawPath(pen,path);
    }

    int HitTest(Point p) {
        if (WindowState == FormWindowState.Normal) {
            int grip = Padding.Left;
            bool left = p.X < grip, right = p.X >= ClientSize.Width-grip;
            if (p.Y < grip) return left ? 13 : right ? 14 : 12;
            if (p.Y >= ClientSize.Height-grip) return left ? 16 : right ? 17 : 15;
            if (left || right) return left ? 10 : 11;
        }
        return p.Y < Padding.Top && GetChildAtPoint(p) == null ? HTCAPTION : 1;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct MinMaxInfo { public Point reserved, maxSize, maxPosition, minTrack, maxTrack; }
    protected override void WndProc(ref Message m) {
        if (m.Msg == WM_NCCALCSIZE) { m.Result = IntPtr.Zero; return; }
        // Keep native activation and resizing, but skip DefWindowProc's stock
        // frame repaint: this window draws its client area right up to the edge.
        if (m.Msg == WM_NCACTIVATE) m.LParam = new IntPtr(-1);
        if (m.Msg == WM_NCHITTEST) {
            var point = PointToClient(new Point(unchecked((int)m.LParam.ToInt64())));
            m.Result = (IntPtr)HitTest(point);
            return;
        }
        if (m.Msg == WM_NCLBUTTONDBLCLK && m.WParam == (IntPtr)HTCAPTION) { ToggleSize(); return; }
        base.WndProc(ref m);
        if (m.Msg == 0x24 && m.LParam != IntPtr.Zero) {
            var screen = Screen.FromHandle(m.HWnd);
            var work = screen.WorkingArea;
            var info = (MinMaxInfo)Marshal.PtrToStructure(m.LParam,typeof(MinMaxInfo));
            info.maxPosition = new Point(work.X-screen.Bounds.X,work.Y-screen.Bounds.Y);
            info.maxSize = new Point(work.Width,work.Height);
            Marshal.StructureToPtr(info,m.LParam,false);
        }
    }

    protected override void Dispose(bool disposing) {
        if (disposing) hints.Dispose();
        base.Dispose(disposing);
    }
}
