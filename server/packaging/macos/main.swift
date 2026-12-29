import Cocoa
import WebKit

@MainActor
final class Desktop: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate {
    private var window: NSWindow!
    private var origin: URL?
    private let smoke = CommandLine.arguments.contains("--smoke")

    func applicationDidFinishLaunching(_ notification: Notification) {
        let menu = NSMenu()
        let appMenu = NSMenu()
        let applicationItem = NSMenuItem()
        applicationItem.submenu = appMenu
        menu.addItem(applicationItem)
        appMenu.addItem(withTitle: "关闭窗口", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        appMenu.addItem(withTitle: "退出 Kagura 窗口", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        let edit = NSMenu(title: "编辑")
        let editItem = NSMenuItem()
        editItem.submenu = edit
        menu.addItem(editItem)
        for (title, action, key) in [("撤销","undo:","z"), ("剪切","cut:","x"), ("复制","copy:","c"),
                                     ("粘贴","paste:","v"), ("全选","selectAll:","a")] {
            edit.addItem(withTitle: title, action: NSSelectorFromString(action), keyEquivalent: key)
        }
        NSApp.mainMenu = menu
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1080, height: 740),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable],
                          backing: .buffered, defer: false)
        window.title = "正在启动 Kagura…"
        window.center()
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)

        let task = Process()
        task.executableURL = Bundle.main.executableURL!.deletingLastPathComponent().appendingPathComponent("kagura-server")
        task.arguments = ["desktop-url"]
        let pipe = Pipe()
        task.standardOutput = pipe
        task.terminationHandler = { process in
            let data = pipe.fileHandleForReading.readDataToEndOfFile()
            let address = String(decoding: data, as: UTF8.self).split(separator: "\n").last.map(String.init) ?? ""
            DispatchQueue.main.async {
                guard process.terminationStatus == 0, let url = URL(string: address),
                      url.scheme == "http", url.host == "127.0.0.1", url.path == "/admin" else {
                    self.fail("请检查端口和 ~/Library/Application Support/Kagura/logs"); return
                }
                self.origin = url
                self.window.title = "Kagura"
                let view = WKWebView(frame: self.window.contentView!.bounds, configuration: WKWebViewConfiguration())
                view.navigationDelegate = self
                view.uiDelegate = self
                self.window.contentView = view
                view.load(URLRequest(url: url))
            }
        }
        do { try task.run() } catch { fail(error.localizedDescription) }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    private func fail(_ reason: String) {
        if smoke { exit(1) }
        let alert = NSAlert()
        alert.messageText = "Kagura 启动失败"
        alert.informativeText = reason
        alert.runModal()
        NSApp.terminate(nil)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if smoke { checkRendered(webView, retries: 40) }
    }

    private func checkRendered(_ view: WKWebView, retries: Int) {
        view.evaluateJavaScript("!!document.querySelector('#app > *')") { value, _ in
            if value as? Bool == true { exit(0) }
            if retries == 0 { exit(1) }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) {
                self.checkRendered(view, retries: retries - 1)
            }
        }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if (error as NSError).code != NSURLErrorCancelled { fail(error.localizedDescription) }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { decisionHandler(.cancel); return }
        if url.scheme == origin?.scheme && url.host == origin?.host && url.port == origin?.port && action.targetFrame != nil {
            decisionHandler(.allow)
        } else {
            decisionHandler(.cancel)
            if action.navigationType == .linkActivated && ["http", "https", "mailto"].contains(url.scheme ?? "") {
                NSWorkspace.shared.open(url)
            }
        }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "确定")
        alert.addButton(withTitle: "取消")
        completionHandler(alert.runModal() == .alertFirstButtonReturn)
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.runModal()
        completionHandler()
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String,
                 defaultText: String?, initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping (String?) -> Void) {
        let alert = NSAlert()
        alert.messageText = prompt
        let input = NSTextField(frame: NSRect(x: 0, y: 0, width: 320, height: 24))
        input.stringValue = defaultText ?? ""
        alert.accessoryView = input
        alert.window.initialFirstResponder = input
        alert.addButton(withTitle: "确定")
        alert.addButton(withTitle: "取消")
        completionHandler(alert.runModal() == .alertFirstButtonReturn ? input.stringValue : nil)
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        completionHandler(panel.runModal() == .OK ? panel.urls : nil)
    }
}

// 顶层代码不在主 actor 上下文里，@MainActor 的 Desktop 不能直接建；
// 这里本来就在主线程，assumeIsolated 是把这个事实告诉编译器（Swift 6 严格并发）
MainActor.assumeIsolated {
    let app = NSApplication.shared
    let delegate = Desktop()
    app.delegate = delegate
    app.setActivationPolicy(.regular)
    app.run()
}
