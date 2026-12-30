import Capacitor
import SwiftUI
import ActivityKit
import UIKit
import WatchConnectivity
import UserNotifications
import WidgetKit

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
        CAPPluginMethod(name: "saveWidget", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setTeeTimeReminders", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setContext", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "save", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "haptic", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "saveWatch", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "read", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "start", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "end", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openExternal", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openNotificationSettings", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openCourseGPS", returnType: CAPPluginReturnPromise)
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
            result["matchPushToStartToken"] = push.matchPushToStartToken ?? NSNull()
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
    /// Share standings + my matches with the widgets (App Group), then refresh them.
    @objc func saveWidget(_ call: CAPPluginCall) {
        guard let context = call.getString("context"), !context.isEmpty,
              let object = call.getObject("data"),
              let bytes = try? JSONSerialization.data(withJSONObject: object),
              let data = try? JSONDecoder().decode(WidgetData.self, from: bytes) else {
            call.reject("Invalid widget data"); return
        }
        Task { @MainActor in
            guard UserDefaults.standard.string(forKey: "rowdy.context") == context else {
                call.reject("Tournament or account changed"); return
            }
            if RowdyShared.widgetData != data {
                RowdyShared.widgetData = data
                WidgetCenter.shared.reloadAllTimelines()
            }
            call.resolve()
        }
    }

    /// Replace every scheduled tee-time reminder with this list.
    @objc func setTeeTimeReminders(_ call: CAPPluginCall) {
        let items = call.getArray("reminders", JSObject.self) ?? []
        TeeTimeReminders.replace(with: items.compactMap { item in
            guard let id = item["id"] as? String, let at = item["at"] as? Double,
                  let title = item["title"] as? String, let body = item["body"] as? String else { return nil }
            return TeeTimeReminders.Reminder(id: id, at: Date(timeIntervalSince1970: at / 1000), title: title, body: body,
                                             link: item["link"] as? String)
        }) { call.resolve() }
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
                RowdyShared.widgetData = nil
                WidgetCenter.shared.reloadAllTimelines()
                TeeTimeReminders.replace(with: []) {}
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
    /// Rowdy Cup's page in iPhone Settings → Notifications (iOS 16+).
    @objc func openNotificationSettings(_ call: CAPPluginCall) {
        Task { @MainActor in
            guard let url = URL(string: UIApplication.openNotificationSettingsURLString) else { call.reject("Unavailable"); return }
            let ok = await UIApplication.shared.open(url, options: [:])
            if ok { call.resolve() } else { call.reject("Unable to open Settings") }
        }
    }
    /// Full-screen hole maps and yardages for a course bundled in CourseMaps/.
    @objc func openCourseGPS(_ call: CAPPluginCall) {
        guard let id = call.getString("courseId"), let course = CourseMap.load(id: id) else { call.reject("Unknown course"); return }
        Task { @MainActor in
            guard let presenter = self.bridge?.viewController, presenter.presentedViewController == nil else {
                call.reject("Unable to open the map"); return
            }
            let screen = UIHostingController(rootView: CourseGPSView(course: course) { [weak presenter] in presenter?.dismiss(animated: true) })
            screen.modalPresentationStyle = .fullScreen
            screen.overrideUserInterfaceStyle = .dark
            presenter.present(screen, animated: true) { call.resolve() }
        }
    }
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
        // No Safari-style link preview on long-press; the app isn't a web page.
        webView?.allowsLinkPreview = false
        // Capacitor turns off the rubber-band bounce; Safari has it, and the
        // fixed header is built so content bounces underneath it.
        webView?.scrollView.bounces = true
        webView?.scrollView.alwaysBounceVertical = true
        bridge?.registerPluginInstance(RowdyNativePlugin())
    }
}

/// Local, time-sensitive "you're on the tee soon" notifications. No server:
/// scheduled from the tee times the app already has.
enum TeeTimeReminders {
    struct Reminder { let id: String; let at: Date; let title: String; let body: String; let link: String? }
    static let prefix = "teetime-"

    static func replace(with reminders: [Reminder], completion: @escaping () -> Void) {
        let center = UNUserNotificationCenter.current()
        center.getPendingNotificationRequests { pending in
            center.removePendingNotificationRequests(withIdentifiers: pending.map(\.identifier).filter { $0.hasPrefix(prefix) })
            let now = Date()
            for reminder in reminders where reminder.at > now {
                let content = UNMutableNotificationContent()
                content.title = reminder.title
                content.body = reminder.body
                content.sound = .default
                content.interruptionLevel = .timeSensitive
                content.threadIdentifier = "teeTime"
                if let link = reminder.link { content.userInfo = ["link": link] }
                let parts = Calendar.current.dateComponents([.year, .month, .day, .hour, .minute, .second], from: reminder.at)
                let trigger = UNCalendarNotificationTrigger(dateMatching: parts, repeats: false)
                center.add(UNNotificationRequest(identifier: prefix + reminder.id, content: content, trigger: trigger))
            }
            completion()
        }
    }
}
