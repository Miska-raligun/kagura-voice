// Kagura 的桌面窗口（KaguraApp.exe）：一个独立窗口里显示管理界面，不用开浏览器。
// 只是个壳：界面还是服务端的 /admin，用系统自带的 WebView2 显示。服务端没在跑就先把托盘版拉起来；关窗口只关壳，她还在托盘里。
// 由系统自带的 .NET Framework 编译器编译（build.ps1），所以只能用 C# 5 的写法（没有 $"" 和 ?.）。
// 任何一步不行（没有 WebView2、被组策略禁了）都退回 Edge 的应用窗口，再不行退回默认浏览器——不能让人点了没反应。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

[assembly: AssemblyTitle("Kagura")]
[assembly: AssemblyProduct("Kagura")]
[assembly: TargetFramework(".NETFramework,Version=v4.6.2")]

static class Native {
  [DllImport("user32.dll")] public static extern bool AllowSetForegroundWindow(int pid);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("dwmapi.dll")] public static extern int DwmSetWindowAttribute(IntPtr h, int attr, ref int value, int size);
}

static class Program {
  const string ShowEvent = @"Local\KaguraAppShow";
  public static readonly string AppDir = Path.GetDirectoryName(Application.ExecutablePath);
  public static readonly string DataDir = Env("KAGURA_DATA_DIR") ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "Kagura");
  // 窗口位置和网页缓存只跟这台电脑有关，不放数据目录（那里会被备份、导出）
  public static readonly string LocalDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Kagura");

  public static string Env(string k) { string v = Environment.GetEnvironmentVariable(k); return string.IsNullOrEmpty(v) ? null : v; }

  public static void Log(string m) {
    try {
      string dir = Path.Combine(DataDir, "logs"), f = Path.Combine(dir, "window.log");
      Directory.CreateDirectory(dir);
      if (File.Exists(f) && new FileInfo(f).Length > 512 * 1024) File.Delete(f);
      File.AppendAllText(f, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss ", CultureInfo.InvariantCulture) + m + "\r\n");
    } catch { /* 记不了日志不影响开窗口 */ }
  }

  /** 端口的读法和服务端 config.ts 一致：环境变量优先，然后 config.json；单独设了管理端口就用它 */
  static int Port() {
    var file = new Dictionary<string, object>();
    try {
      string f = Path.Combine(DataDir, "config.json");
      if (File.Exists(f)) file = new JavaScriptSerializer { MaxJsonLength = int.MaxValue }.Deserialize<Dictionary<string, object>>(File.ReadAllText(f)) ?? file;
    } catch (Exception e) { Log("config.json 读不出来，按默认端口: " + e.Message); }
    int admin = Num(Env("KAGURA_ADMIN_PORT"), file, "admin_port", 0);
    return admin > 0 ? admin : Num(Env("KAGURA_PORT"), file, "port", 5000);
  }
  static int Num(string env, Dictionary<string, object> file, string key, int dflt) {
    int n; object v;
    if (env != null && int.TryParse(env, out n)) return n;
    return file.TryGetValue(key, out v) && v != null && int.TryParse(Convert.ToString(v, CultureInfo.InvariantCulture), out n) ? n : dflt;
  }

  public static void OpenBrowser(string url) {
    try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); } catch (Exception e) { Log("打不开浏览器: " + e.Message); }
  }

  /** 用不了 WebView2：Edge 的应用窗口（没有地址栏）→ 默认浏览器 */
  public static void Fallback(string url, string why) {
    Log("fallback: " + why);
    try { Process.Start(new ProcessStartInfo("msedge.exe", "--app=" + url) { UseShellExecute = true }); }
    catch { OpenBrowser(url); }
  }

  [STAThread]
  static void Main(string[] args) {
    bool first;
    using (var show = new EventWaitHandle(false, EventResetMode.AutoReset, ShowEvent, out first)) {
      if (!first) {                                  // 已经开着：让那个窗口到前面来
        Native.AllowSetForegroundWindow(-1);
        show.Set();
        return;
      }
      Application.EnableVisualStyles();
      Application.SetCompatibleTextRenderingDefault(false);
      // 服务端打开窗口时可以指定停在哪一页，例如 --page=#/settings/wizard。只收页内地址，不收网址
      string page = "";
      foreach (string a in args) if (a.StartsWith("--page=#/", StringComparison.Ordinal)) page = a.Substring(7);
      var win = new MainWindow("http://127.0.0.1:" + Port(), page);
      IntPtr handle = win.Handle;                    // 先把句柄建出来，下面的回调才能 BeginInvoke
      ThreadPool.RegisterWaitForSingleObject(show, delegate { try { win.BeginInvoke(new Action(win.BringUp)); } catch (InvalidOperationException) { } }, null, -1, false);
      Application.Run(win);
    }
  }
}

class MainWindow : Form {
  // 把页面底色报出来，标题栏跟着变（深浅主题切换时也报）
  const string ThemeScript = @"if (window.top === window) addEventListener('DOMContentLoaded', () => {
    const tell = () => chrome.webview.postMessage('bg:' + getComputedStyle(document.documentElement).getPropertyValue('--bg').trim());
    tell(); new MutationObserver(tell).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    matchMedia('(prefers-color-scheme: light)').addEventListener('change', tell); });";

  readonly string origin, stateFile = Path.Combine(Program.LocalDir, "window.txt");
  readonly WebView2 web = new WebView2();
  readonly Panel cover = new Panel();
  readonly Label text = new Label();
  readonly Button start = new Button(), logs = new Button();
  readonly System.Windows.Forms.Timer poll = new System.Windows.Forms.Timer();
  string page, bg = "#041c1c";
  int misses;
  bool loaded, checking;

  public MainWindow(string origin, string page) {
    this.origin = origin; this.page = page;
    Text = "Kagura";
    try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }
    AutoScaleMode = AutoScaleMode.Dpi;
    MinimumSize = new Size(420, 480);
    RestoreState();
    cover.Dock = DockStyle.Fill;
    text.AutoSize = false; text.TextAlign = ContentAlignment.MiddleCenter; text.Font = new Font("Microsoft YaHei UI", 12f);
    start.Text = "启动"; logs.Text = "打开日志文件夹";
    foreach (Button b in new[] { start, logs }) { b.AutoSize = true; b.FlatStyle = FlatStyle.Flat; b.Padding = new Padding(12, 4, 12, 4); b.Font = new Font("Microsoft YaHei UI", 10f); }
    start.Click += delegate { Launch(); };
    logs.Click += delegate { string d = Path.Combine(Program.DataDir, "logs"); try { Directory.CreateDirectory(d); Process.Start("explorer.exe", "\"" + d + "\""); } catch (Exception e) { Program.Log(e.Message); } };
    cover.Controls.AddRange(new Control[] { text, start, logs });
    cover.Layout += delegate { Arrange(); };
    web.Dock = DockStyle.Fill;
    Controls.Add(cover); Controls.Add(web);
    Tint(bg);
    poll.Interval = 5000; poll.Tick += delegate { Watch(); };
    Load += delegate { Launch(); };
    FormClosing += delegate { SaveState(); };
  }

  void Arrange() {
    int mid = cover.Height / 2, gap = 12, w = start.Width + gap + logs.Width, x = (cover.Width - w) / 2;
    text.SetBounds(0, mid - 90, cover.Width, 80);
    start.Location = new Point(x, mid); logs.Location = new Point(x + start.Width + gap, mid);
  }
  void Cover(string msg, bool buttons) { text.Text = msg; start.Visible = logs.Visible = buttons; cover.Visible = true; cover.BringToFront(); Arrange(); }

  public void BringUp() {
    if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
    Show(); Activate(); Native.SetForegroundWindow(Handle);
  }

  // ── 服务端 ──
  /** 是 Kagura 在应答才算（端口可能被别的程序占着） */
  Task<bool> Up() {
    return Task.Run(delegate {
      try {
        var r = (HttpWebRequest)WebRequest.Create(origin + "/health");
        r.Proxy = null; r.Timeout = r.ReadWriteTimeout = 3000;
        using (var res = r.GetResponse()) using (var s = new StreamReader(res.GetResponseStream())) return s.ReadToEnd().Replace(" ", "").Contains("\"app\":\"kagura\"");
      } catch (Exception) { return false; }
    });
  }

  async void Launch() {
    poll.Stop();
    Cover("Kagura 正在启动…", false);
    try {
      if (!await Up()) {
        string tray = Path.Combine(Program.AppDir, "kagura-tray.exe");
        Program.Log("服务端没在跑，启动 " + tray);
        Process.Start(new ProcessStartInfo(tray, "--tray --no-browser") { UseShellExecute = false, WorkingDirectory = Program.AppDir });
        var until = DateTime.UtcNow.AddSeconds(60);
        while (!await Up()) {
          if (IsDisposed) return;
          if (DateTime.UtcNow > until) { Program.Log("等了 60 秒服务端还没起来"); Cover("Kagura 没能启动。\n日志里有原因。", true); poll.Start(); return; }
          await Task.Delay(500);
        }
      }
      if (IsDisposed) return;
      await Browse();
    } catch (Exception e) {
      if (IsDisposed) return;
      Program.Log("启动失败: " + e);
      Cover("Kagura 没能启动。\n" + e.Message, true);
    }
    if (!IsDisposed) poll.Start();
  }

  async void Watch() {
    if (checking) return;
    checking = true;
    bool up = await Up();
    checking = false;
    if (IsDisposed || !poll.Enabled) return;
    if (!up) { if (++misses == 3) Cover("Kagura 没在运行，或者正在重启。", true); return; }
    misses = 0;
    if (!cover.Visible) return;
    if (loaded) cover.Visible = false; else Launch();       // 页面还在，直接露出来：没发出去的字不会丢
  }

  // ── 网页 ──
  async Task Browse() {
    if (web.CoreWebView2 != null) { web.CoreWebView2.Navigate(origin + "/admin" + page); return; }
    // WEBVIEW2_* 环境变量本该由 loader 自己认，CI 上实测三个都没生效（远程调试口、executable 目录、数据目录），
    // 自己读出来显式传，行为确定；冒烟也靠它模拟没有 WebView2 的电脑
    string userData = Program.Env("WEBVIEW2_USER_DATA_FOLDER") ?? Path.Combine(Program.LocalDir, "WebView2");
    bool firstTime = !Directory.Exists(userData);
    // 装好后第一次打开、还没配模型：直接停在设置向导
    if (page == "" && firstTime && await NeedSetup()) page = "#/settings/wizard";
    try {
      var env = await CoreWebView2Environment.CreateAsync(Program.Env("WEBVIEW2_BROWSER_EXECUTABLE_FOLDER"), userData);
      await web.EnsureCoreWebView2Async(env);
    } catch (Exception e) {
      if (IsDisposed) return;
      Program.Fallback(origin + "/admin" + page, e.GetType().Name + " " + e.Message);
      Close();
      return;
    }
    var core = web.CoreWebView2;
    core.Settings.IsStatusBarEnabled = false;
    core.Settings.AreDevToolsEnabled = false;
    core.NavigationStarting += delegate(object s, CoreWebView2NavigationStartingEventArgs e) {
      if (Ours(e.Uri)) return;
      e.Cancel = true;                                       // 窗口里只放自己的界面，外面的网页交给浏览器
      Outside(e.Uri);
    };
    core.NewWindowRequested += delegate(object s, CoreWebView2NewWindowRequestedEventArgs e) { e.Handled = true; if (e.IsUserInitiated) Outside(e.Uri); };
    core.NavigationCompleted += delegate(object s, CoreWebView2NavigationCompletedEventArgs e) {
      // 带上停在哪一页：出问题时看日志就知道，冒烟也靠它确认第一次停在设置向导
      Program.Log("页面 " + (e.IsSuccess ? "ok " : "失败 " + e.WebErrorStatus + " ") + core.Source);
      if (!e.IsSuccess) return;                              // 服务端刚好没了：Watch 会盖上提示
      loaded = true; misses = 0; cover.Visible = false; web.Focus();
    };
    core.WebMessageReceived += delegate(object s, CoreWebView2WebMessageReceivedEventArgs e) {
      string m = null;
      try { m = e.TryGetWebMessageAsString(); } catch (ArgumentException) { }
      if (Ours(e.Source) && m != null && m.StartsWith("bg:", StringComparison.Ordinal)) Tint(m.Substring(3));
    };
    core.ProcessFailed += delegate(object s, CoreWebView2ProcessFailedEventArgs e) {
      Program.Log("网页进程出错: " + e.ProcessFailedKind);
      if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessExited) core.Reload();
      else if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.BrowserProcessExited) { Cover("窗口出错了，关掉再打开就好。", false); poll.Stop(); }
    };
    await core.AddScriptToExecuteOnDocumentCreatedAsync(ThemeScript);
    core.Navigate(origin + "/admin" + page);
  }

  bool Ours(string uri) { return uri == "about:blank" || uri.StartsWith(origin + "/", StringComparison.OrdinalIgnoreCase) || uri.StartsWith("blob:" + origin + "/", StringComparison.OrdinalIgnoreCase); }
  static void Outside(string uri) {
    Uri u;
    if (Uri.TryCreate(uri, UriKind.Absolute, out u) && (u.Scheme == "http" || u.Scheme == "https")) Program.OpenBrowser(u.AbsoluteUri);
  }
  Task<bool> NeedSetup() {
    return Task.Run(delegate {
      try { using (var c = new WebClient { Proxy = null }) return c.DownloadString(origin + "/api/admin/overview").Replace(" ", "").Contains("\"setup_needed\":true"); }
      catch (Exception) { return false; }
    });
  }

  // ── 外观、位置 ──
  void Tint(string hex) {
    Color c;
    try { c = ColorTranslator.FromHtml(hex); } catch (Exception) { return; }
    if (c.IsEmpty || c.A != 255) return;
    bg = ColorTranslator.ToHtml(c);
    bool dark = c.GetBrightness() < 0.5f;
    Color fg = dark ? Color.White : Color.FromArgb(40, 40, 40);
    BackColor = cover.BackColor = c; web.DefaultBackgroundColor = c;
    text.ForeColor = start.ForeColor = logs.ForeColor = fg;
    int on = dark ? 1 : 0, rgb = ColorTranslator.ToWin32(c);
    try { Native.DwmSetWindowAttribute(Handle, 20, ref on, 4); Native.DwmSetWindowAttribute(Handle, 35, ref rgb, 4); } catch (Exception) { /* 老系统没有，用默认标题栏 */ }
  }

  void RestoreState() {
    StartPosition = FormStartPosition.CenterScreen;
    var area = Screen.PrimaryScreen.WorkingArea;
    Size = new Size(Math.Min(1280, area.Width * 9 / 10), Math.Min(860, area.Height * 9 / 10));
    try {
      if (!File.Exists(stateFile)) return;
      string[] p = File.ReadAllText(stateFile).Split(',');
      var r = new Rectangle(int.Parse(p[0]), int.Parse(p[1]), int.Parse(p[2]), int.Parse(p[3]));
      bg = p[5];
      // 上次在的那块屏幕拔掉了：标题栏得看得见才用旧位置
      var bar = new Rectangle(r.X + 40, r.Y, Math.Max(1, r.Width - 80), 30);
      foreach (Screen s in Screen.AllScreens) if (s.WorkingArea.IntersectsWith(bar) && r.Y >= s.WorkingArea.Y - 10) { StartPosition = FormStartPosition.Manual; Bounds = r; break; }
      if (p[4] == "1") WindowState = FormWindowState.Maximized;
    } catch (Exception e) { Program.Log("窗口位置没读出来: " + e.Message); }
  }
  void SaveState() {
    try {
      var r = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;
      Directory.CreateDirectory(Program.LocalDir);
      File.WriteAllText(stateFile, string.Join(",", new[] { r.X.ToString(), r.Y.ToString(), r.Width.ToString(), r.Height.ToString(), WindowState == FormWindowState.Maximized ? "1" : "0", bg }));
    } catch (Exception e) { Program.Log("窗口位置没存上: " + e.Message); }
  }
}
