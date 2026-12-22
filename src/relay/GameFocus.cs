using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Windows.Forms;

// 只在原神位于前台时订阅原始鼠标消息。不读取坐标或键盘内容。
public sealed class GameFocus : NativeWindow
{
    [StructLayout(LayoutKind.Sequential)]
    private struct Device
    {
        public ushort Page, Usage;
        public uint Flags;
        public IntPtr Target;
    }

    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out int pid);
    [DllImport("user32.dll")] private static extern bool RegisterRawInputDevices(ref Device device, uint count, uint size);

    private readonly Stopwatch clock = Stopwatch.StartNew();
    private IntPtr game, previous;
    private long resumeAt, reportAt;
    private string last;

    private static bool IsGame(IntPtr window)
    {
        int pid;
        if (window == IntPtr.Zero || GetWindowThreadProcessId(window, out pid) == 0) return false;
        try {
            using (var process = Process.GetProcessById(pid)) {
                var name = process.ProcessName;
                return name.Equals("YuanShen", StringComparison.OrdinalIgnoreCase)
                    || name.Equals("GenshinImpact", StringComparison.OrdinalIgnoreCase);
            }
        } catch { return false; }
    }

    private void Report(string state)
    {
        if (last == state && clock.ElapsedMilliseconds < reportAt) return;
        last = state;
        reportAt = clock.ElapsedMilliseconds + 160;
        Console.WriteLine(state);
        Console.Out.Flush();
    }

    protected override void WndProc(ref Message message)
    {
        if (message.Msg == 0x00FF && game != IntPtr.Zero && GetForegroundWindow() == game) {
            resumeAt = clock.ElapsedMilliseconds + 3000;
            Report("mouse");
        }
        base.WndProc(ref message);
    }

    private void Poll()
    {
        var front = GetForegroundWindow();
        if (front != previous) {
            previous = front;
            if (game != IntPtr.Zero) {
                game = IntPtr.Zero;
                Report("away");
                var remove = new Device { Page = 1, Usage = 2, Flags = 1 };
                RegisterRawInputDevices(ref remove, 1, (uint)Marshal.SizeOf(remove));
            }
            if (IsGame(front)) {
                var input = new Device { Page = 1, Usage = 2, Flags = 0x100, Target = Handle };
                if (!RegisterRawInputDevices(ref input, 1, (uint)Marshal.SizeOf(input))) {
                    previous = IntPtr.Zero;
                    Report("error");
                    return;
                }
                game = front;
                resumeAt = clock.ElapsedMilliseconds + 3000;
            }
        }
        Report(game == IntPtr.Zero ? "away" : clock.ElapsedMilliseconds < resumeAt ? "mouse" : "ready");
    }

    public static void Run()
    {
        var window = new GameFocus();
        window.CreateHandle(new CreateParams { Parent = new IntPtr(-3) }); // HWND_MESSAGE
        // 转接程序关闭管道时一起退出。
        var closed = System.Threading.Tasks.Task.Run(() => Console.ReadLine());
        using (var timer = new Timer { Interval = 20 }) {
            timer.Tick += delegate {
                if (closed.IsCompleted) Application.ExitThread();
                else window.Poll();
            };
            timer.Start();
            try { Application.Run(); }
            finally { window.DestroyHandle(); }
        }
    }
}
