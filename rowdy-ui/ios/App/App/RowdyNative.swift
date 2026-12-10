import Capacitor
import ActivityKit
import UIKit
import WatchConnectivity
import UserNotifications

@objc(RowdyNativePlugin)
public class RowdyNativePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "RowdyNativePlugin"
    public let jsName = "RowdyNative"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "getPush", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "requestPush", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setLiveActivities", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "takePendingLink", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setBadge", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setContext", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "save", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "haptic", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "saveWatch", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "read", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "start", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "end", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openExternal", returnType: CAPPluginReturnPromise)
    ]
    public override func load() {
        RowdyPush.shared.onOpenLink = { [weak self] link in
            self?.notifyListeners("openLink", data: ["link": link], retainUntilConsumed: true)
        }
    }
    @objc func getPush(_ call: CAPPluginCall) {
        let push = RowdyPush.shared
        Task {
            let permission = await push.permissionStatus()
            var result: JSObject = [
                "deviceId": push.deviceId,
                "deviceSecret": push.deviceSecret,
                "env": push.env,
                "permission": permission,
                "liveActivitiesEnabled": push.liveActivitiesEnabled,
                "liveActivitiesAllowed": ActivityAuthorizationInfo().areActivitiesEnabled,
                "appVersion": Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "",
            ]
            result["apnsToken"] = push.apnsToken ?? NSNull()
            result["pushToStartToken"] = push.pushToStartToken ?? NSNull()
            call.resolve(result)
        }
    }
    @objc func requestPush(_ call: CAPPluginCall) {
        Task {
            let granted = await RowdyPush.shared.requestPermission()
            // The APNs token arrives asynchronously; give it a moment.
            for _ in 0..<20 where granted && RowdyPush.shared.apnsToken == nil {
                try? await Task.sleep(nanoseconds: 150_000_000)
            }
            call.resolve(["granted": granted])
        }
    }
    @objc func setLiveActivities(_ call: CAPPluginCall) {
        RowdyPush.shared.liveActivitiesEnabled = call.getBool("enabled") ?? true
        call.resolve()
    }
    /// App icon badge = unread notifications (0 clears it). Needs push permission.
    @objc func setBadge(_ call: CAPPluginCall) {
        let count = max(0, call.getInt("count") ?? 0)
        UNUserNotificationCenter.current().setBadgeCount(count) { _ in call.resolve() }
    }
    @objc func takePendingLink(_ call: CAPPluginCall) {
        if let link = RowdyPush.shared.takePendingLink() { call.resolve(["link": link]) }
        else { call.resolve(["link": NSNull()]) }
    }
    @objc func setContext(_ call: CAPPluginCall) {
        guard let context = call.getString("context") else { call.reject("Missing context"); return }
        Task { @MainActor in
            if RowdyStore.setContext(context) {
                WatchBridge.shared.clear()
                await RowdyStore.end()
            }
            call.resolve()
        }
    }
    @objc func save(_ call: CAPPluginCall) {
        guard let context = call.getString("context"), !context.isEmpty,
              let object = call.getObject("snapshot"),
              let bytes = try? JSONSerialization.data(withJSONObject: object),
              let snapshot = try? JSONDecoder().decode(RowdySnapshot.self, from: bytes),
              snapshot.updatedAt.isFinite, snapshot.updatedAt > 0,
              snapshot.pointsA.isFinite, snapshot.pointsB.isFinite else { call.reject("Invalid standings"); return }
        Task { @MainActor in
            guard UserDefaults.standard.string(forKey: "rowdy.context") == context else { call.reject("Tournament or account changed"); return }
            RowdyStore.snapshot = snapshot
            // Running activities are kept current by server pushes; only end
            // ones that belong to a different tournament.
            for activity in Activity<RowdyAttributes>.activities where activity.attributes.tournamentId != snapshot.tournamentId {
                await activity.end(nil, dismissalPolicy: .immediate)
            }
            call.resolve()
        }
    }
    @objc func haptic(_ call: CAPPluginCall) {
        let kind = call.getString("kind") ?? "selection"
        Task { @MainActor in
            switch kind {
            case "selection": UISelectionFeedbackGenerator().selectionChanged()
            case "success": UINotificationFeedbackGenerator().notificationOccurred(.success)
            case "queued": UIImpactFeedbackGenerator(style: .soft).impactOccurred()
            case "error": UINotificationFeedbackGenerator().notificationOccurred(.error)
            default: call.reject("Unknown haptic"); return
            }
            call.resolve()
        }
    }
    @objc func saveWatch(_ call: CAPPluginCall) {
        guard let context = call.getString("context"), !context.isEmpty,
              let object = call.getObject("snapshot"),
              let bytes = try? JSONSerialization.data(withJSONObject: object),
              (try? JSONDecoder().decode(WatchSnapshot.self, from: bytes)) != nil else {
            call.reject("Invalid Watch snapshot"); return
        }
        Task { @MainActor in
            guard UserDefaults.standard.string(forKey: "rowdy.context") == context else {
                call.reject("Tournament or account changed"); return
            }
            WatchBridge.shared.save(bytes)
            call.resolve()
        }
    }
    @objc func read(_ call: CAPPluginCall) {
        var result: JSObject = ["active": !Activity<RowdyAttributes>.activities.isEmpty, "snapshot": NSNull()]
        let watch = WCSession.default
        result["watch"] = ["paired": watch.isPaired, "installed": watch.isWatchAppInstalled, "reachable": watch.isReachable] as JSObject
        if let snapshot = RowdyStore.snapshot {
            // Build JS values explicitly: Foundation's JSON object can contain
            // NSString values that fail a cast to Capacitor's JSValue protocol.
            let value: JSObject = [
                "tournamentId": snapshot.tournamentId,
                "tournamentName": snapshot.tournamentName,
                "teamA": snapshot.teamA, "teamB": snapshot.teamB,
                "pointsA": snapshot.pointsA, "pointsB": snapshot.pointsB,
                "updatedAt": snapshot.updatedAt
            ]
            result["snapshot"] = value
        }
        call.resolve(result)
    }
    @objc func start(_ call: CAPPluginCall) {
        Task { @MainActor in
            guard ActivityAuthorizationInfo().areActivitiesEnabled else { call.reject("Live Activities are disabled in iPhone settings."); return }
            guard let snapshot = RowdyStore.snapshot else { call.reject("Open the standings while online first."); return }
            await RowdyStore.end()
            do {
                let activity = try Activity.request(attributes: RowdyAttributes(tournamentId: snapshot.tournamentId), content: ActivityContent(state: RowdyAttributes.ContentState(snapshot: snapshot), staleDate: Date().addingTimeInterval(2 * 60 * 60)), pushType: .token)
                RowdyPush.shared.observe(activity)
                call.resolve()
            } catch { call.reject(error.localizedDescription) }
        }
    }
    @objc func end(_ call: CAPPluginCall) { Task { await RowdyStore.end(); call.resolve() } }
    @objc func openExternal(_ call: CAPPluginCall) {
        guard let value = call.getString("url"), let url = URL(string: value),
              ["https", "http", "mailto", "tel"].contains(url.scheme?.lowercased() ?? "") else { call.reject("Unsupported URL"); return }
        Task { @MainActor in
            let ok = await UIApplication.shared.open(url, options: [:])
            if ok { call.resolve() } else { call.reject("Unable to open browser") }
        }
    }
}

class RowdyViewController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        webView?.allowsBackForwardNavigationGestures = true
        // Capacitor turns off the rubber-band bounce; Safari has it, and the
        // fixed header is built so content bounces underneath it.
        webView?.scrollView.bounces = true
        webView?.scrollView.alwaysBounceVertical = true
        bridge?.registerPluginInstance(RowdyNativePlugin())
    }
}
