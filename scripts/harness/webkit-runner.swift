// Offscreen WKWebView runner for verifying InfiArxiv's reader in real WebKit.
//
// Compile:
//   swiftc -O -framework Cocoa -framework WebKit scripts/harness/webkit-runner.swift -o scratch/bin/webkit-runner
//
// Usage:
//   webkit-runner --url <url> --png <out.png> [--json <out.json>]
//                 [--width 1000] [--height 1300] [--timeout 30] [--eval <js>]
import Cocoa
import WebKit

struct Options {
    var url: String = ""
    var pngPath: String = ""
    var jsonPath: String = ""
    var evalExpr: String = ""
    var width: Double = 1000
    var height: Double = 1300
    var timeout: Double = 30
}

func fail(_ msg: String, code: Int32 = 1) -> Never {
    FileHandle.standardError.write(Data((msg + "\n").utf8))
    exit(code)
}

func parseArgs() -> Options {
    var opts = Options()
    let args = Array(CommandLine.arguments.dropFirst())
    var i = 0
    while i < args.count {
        let a = args[i]
        func nextVal() -> String {
            i += 1
            guard i < args.count else { fail("Missing value for \(a)", code: 2) }
            return args[i]
        }
        func nextDouble() -> Double {
            let s = nextVal()
            guard let v = Double(s) else { fail("Invalid number for \(a): \(s)", code: 2) }
            return v
        }
        switch a {
        case "--url": opts.url = nextVal()
        case "--png": opts.pngPath = nextVal()
        case "--json": opts.jsonPath = nextVal()
        case "--eval": opts.evalExpr = nextVal()
        case "--width": opts.width = nextDouble()
        case "--height": opts.height = nextDouble()
        case "--timeout": opts.timeout = nextDouble()
        case "-h", "--help":
            fail("Usage: webkit-runner --url <url> [--png <out.png>] [--json <out.json>] [--width 1000] [--height 1300] [--timeout 30] [--eval <js>]", code: 0)
        default:
            fail("Unknown option: \(a)", code: 2)
        }
        i += 1
    }
    if opts.url.isEmpty {
        fail("Option --url is required.", code: 2)
    }
    return opts
}

final class RunnerDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate {
    let opts: Options
    var window: NSWindow!
    var webView: WKWebView!
    var pollTimer: Timer?
    var deadline: Date = Date()
    var finishing = false

    init(opts: Options) {
        self.opts = opts
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let rect = NSRect(x: 0, y: 0, width: opts.width, height: opts.height)
        let config = WKWebViewConfiguration()
        config.preferences.setValue(true, forKey: "developerExtrasEnabled")

        let wv = WKWebView(frame: rect, configuration: config)
        wv.navigationDelegate = self

        // Offscreen windows cause WebKit to pause requestAnimationFrame and skip
        // pdf.js canvas rendering unless occlusion detection is disabled on the
        // WKWebView itself (not NSWindow). KVC setValue crashes on this selector,
        // so invoke it via Objective-C runtime method(for:) + @convention(c).
        let sel = NSSelectorFromString("_setWindowOcclusionDetectionEnabled:")
        if wv.responds(to: sel), let imp = wv.method(for: sel) {
            typealias SetOcclusionFn = @convention(c) (AnyObject, Selector, ObjCBool) -> Void
            let fn = unsafeBitCast(imp, to: SetOcclusionFn.self)
            fn(wv, sel, ObjCBool(false))
        }

        let win = NSWindow(
            contentRect: NSRect(x: -16000, y: -16000, width: opts.width, height: opts.height),
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        win.isReleasedWhenClosed = false
        win.contentView = wv
        win.orderBack(nil)

        self.window = win
        self.webView = wv
        self.deadline = Date().addingTimeInterval(opts.timeout)

        guard let targetURL = URL(string: opts.url) else {
            fail("Invalid URL: \(opts.url)")
        }
        wv.load(URLRequest(url: targetURL))

        self.pollTimer = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in
            self?.poll()
        }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        fail("WKWebView navigation failed: \(error.localizedDescription)")
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        fail("WKWebView provisional navigation failed: \(error.localizedDescription)")
    }

    func poll() {
        if finishing { return }
        if Date() > deadline {
            webView.evaluateJavaScript("window.__HARNESS__ ? JSON.stringify({status: window.__HARNESS__.status, error: window.__HARNESS__.error, errors: window.__HARNESS__.errors, result: window.__HARNESS__.result()}) : 'no __HARNESS__'") { val, _ in
                fail("Timed out after \(Int(self.opts.timeout))s waiting for DONE. State: \(val ?? "nil")")
            }
            finishing = true
            return
        }

        webView.evaluateJavaScript("window.__HARNESS__ ? window.__HARNESS__.status : ''") { [weak self] val, _ in
            guard let self = self, !self.finishing else { return }
            let status = val as? String ?? ""
            if status == "error" {
                self.finishing = true
                self.pollTimer?.invalidate()
                self.webView.evaluateJavaScript("window.__HARNESS__?.error || 'unknown error'") { errVal, _ in
                    fail("Harness page error: \(errVal ?? "unknown")")
                }
            } else if status == "done" {
                self.finishing = true
                self.pollTimer?.invalidate()
                self.collectAndSnapshot()
            }
        }
    }

    func collectAndSnapshot() {
        let js: String
        if !opts.evalExpr.isEmpty {
            js = "JSON.stringify({ result: window.__HARNESS__.result(), eval: (\(opts.evalExpr)) })"
        } else {
            js = "JSON.stringify(window.__HARNESS__.result())"
        }

        webView.evaluateJavaScript(js) { [weak self] val, err in
            guard let self = self else { return }
            if let err = err {
                fail("Failed to evaluate result JS: \(err.localizedDescription)")
            }
            let jsonText = val as? String ?? "{}"
            if !self.opts.jsonPath.isEmpty {
                do {
                    let url = URL(fileURLWithPath: self.opts.jsonPath)
                    try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
                    try jsonText.write(to: url, atomically: true, encoding: .utf8)
                } catch {
                    fail("Failed to write JSON to \(self.opts.jsonPath): \(error.localizedDescription)")
                }
            }

            if self.opts.pngPath.isEmpty {
                if self.opts.jsonPath.isEmpty {
                    FileHandle.standardOutput.write(Data((jsonText + "\n").utf8))
                }
                exit(0)
            }

            let snapCfg = WKSnapshotConfiguration()
            snapCfg.rect = CGRect(x: 0, y: 0, width: self.opts.width, height: self.opts.height)
            snapCfg.snapshotWidth = NSNumber(value: self.opts.width)

            self.webView.takeSnapshot(with: snapCfg) { image, snapErr in
                if let snapErr = snapErr {
                    fail("takeSnapshot failed: \(snapErr.localizedDescription)")
                }
                guard let image = image,
                      let tiff = image.tiffRepresentation,
                      let rep = NSBitmapImageRep(data: tiff),
                      let pngData = rep.representation(using: .png, properties: [:]) else {
                    fail("Failed to encode snapshot as PNG")
                }
                do {
                    let url = URL(fileURLWithPath: self.opts.pngPath)
                    try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
                    try pngData.write(to: url)
                } catch {
                    fail("Failed to write PNG to \(self.opts.pngPath): \(error.localizedDescription)")
                }

                if self.opts.jsonPath.isEmpty {
                    FileHandle.standardOutput.write(Data((jsonText + "\n").utf8))
                }
                exit(0)
            }
        }
    }
}

let opts = parseArgs()
let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
let delegate = RunnerDelegate(opts: opts)
app.delegate = delegate
app.run()
