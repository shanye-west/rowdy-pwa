import ActivityKit
import Foundation
import UIKit
import UserNotifications

/// Native push for Rowdy Cup: APNs alert registration, Live Activity push
/// tokens, and notification taps.
///
/// Identity: a random deviceId + deviceSecret are created on first launch. The
/// web layer (signed in) binds them to the player via the registerNativeDevice
/// callable. Tokens that iOS issues later, possibly while the app is in the
/// background with no web view running, are sent straight to the
/// reportNativeTokens callable, authorized by the device secret.
final class RowdyPush: NSObject, UNUserNotificationCenterDelegate {
    static let shared = RowdyPush()

    /// Cloud Functions base (us-central1, project rowdy-pwa).
    private let functionsBase = "https://us-central1-rowdy-pwa.cloudfunctions.net"
    private let defaults = UserDefaults.standard

    #if DEBUG
    let env = "sandbox"
    #else
    let env = "production"
    #endif

    /// Called on the main thread when the user taps a notification.
    var onOpenLink: ((String) -> Void)?
    /// Link from a tap that arrived before the web layer was listening.
    private(set) var pendingLink: String?

    private var observedActivities = Set<String>()

    // MARK: Identity

    var deviceId: String {
        if let id = defaults.string(forKey: "rowdy.push.deviceId") { return id }
        let id = UUID().uuidString
        defaults.set(id, forKey: "rowdy.push.deviceId")
        return id
    }

    var deviceSecret: String {
        if let secret = defaults.string(forKey: "rowdy.push.deviceSecret") { return secret }
        var bytes = [UInt8](repeating: 0, count: 32)
        _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        let secret = bytes.map { String(format: "%02x", $0) }.joined()
        defaults.set(secret, forKey: "rowdy.push.deviceSecret")
        return secret
    }

    var apnsToken: String? { defaults.string(forKey: "rowdy.push.apnsToken") }
    var pushToStartToken: String? { defaults.string(forKey: "rowdy.push.startToken") }
    var matchPushToStartToken: String? { defaults.string(forKey: "rowdy.push.matchStartToken") }

    /// Whether Live Activities start on their own when a round begins.
    var liveActivitiesEnabled: Bool {
        get { defaults.object(forKey: "rowdy.push.liveActivities") as? Bool ?? true }
        set { defaults.set(newValue, forKey: "rowdy.push.liveActivities") }
    }

    // MARK: Launch

    func activate() {
        UNUserNotificationCenter.current().delegate = self
        UNUserNotificationCenter.current().setNotificationCategories(NotificationActions.categories)
        UNUserNotificationCenter.current().getNotificationSettings { settings in
            if settings.authorizationStatus == .authorized || settings.authorizationStatus == .provisional {
                DispatchQueue.main.async { UIApplication.shared.registerForRemoteNotifications() }
            }
        }
        observePushToStart()
        observeActivities()
    }

    /// Ask for permission (shows the system prompt the first time).
    func requestPermission() async -> Bool {
        let granted = (try? await UNUserNotificationCenter.current()
            .requestAuthorization(options: [.alert, .sound, .badge])) ?? false
        if granted { await MainActor.run { UIApplication.shared.registerForRemoteNotifications() } }
        return granted
    }

    func permissionStatus() async -> String {
        switch await UNUserNotificationCenter.current().notificationSettings().authorizationStatus {
        case .authorized, .provisional, .ephemeral: return "granted"
        case .denied: return "denied"
        default: return "prompt"
        }
    }

    // MARK: Tokens

    func didRegister(deviceToken: Data) {
        let token = deviceToken.map { String(format: "%02x", $0) }.joined()
        guard token != apnsToken else { return }
        defaults.set(token, forKey: "rowdy.push.apnsToken")
        report(["apnsToken": token])
    }

    private func observePushToStart() {
        Task {
            for await data in Activity<RowdyAttributes>.pushToStartTokenUpdates {
                let token = data.map { String(format: "%02x", $0) }.joined()
                guard token != pushToStartToken else { continue }
                defaults.set(token, forKey: "rowdy.push.startToken")
                report(["pushToStartToken": token])
            }
        }
        Task {
            for await data in Activity<RowdyMatchAttributes>.pushToStartTokenUpdates {
                let token = data.map { String(format: "%02x", $0) }.joined()
                guard token != matchPushToStartToken else { continue }
                defaults.set(token, forKey: "rowdy.push.matchStartToken")
                report(["matchPushToStartToken": token])
            }
        }
    }

    /// Track every activity (started in-app or by a server push-to-start) and
    /// report its update token, so the server can keep it current.
    private func observeActivities() {
        for activity in Activity<RowdyAttributes>.activities { observe(activity) }
        for activity in Activity<RowdyMatchAttributes>.activities { observeMatch(activity) }
        Task {
            for await activity in Activity<RowdyAttributes>.activityUpdates { observe(activity) }
        }
        Task {
            for await activity in Activity<RowdyMatchAttributes>.activityUpdates { observeMatch(activity) }
        }
    }

    func observeMatch(_ activity: Activity<RowdyMatchAttributes>) {
        guard !observedActivities.contains(activity.id) else { return }
        observedActivities.insert(activity.id)
        let attrs = activity.attributes
        Task {
            for await data in activity.pushTokenUpdates {
                let token = data.map { String(format: "%02x", $0) }.joined()
                report(["activity": ["activityId": activity.id, "kind": "match", "matchId": attrs.matchId,
                                     "tournamentId": attrs.tournamentId, "token": token]])
            }
        }
        Task {
            for await state in activity.activityStateUpdates where state == .ended || state == .dismissed {
                report(["activity": ["activityId": activity.id, "ended": true]])
                break
            }
        }
    }

    func observe(_ activity: Activity<RowdyAttributes>) {
        guard !observedActivities.contains(activity.id) else { return }
        observedActivities.insert(activity.id)
        let tournamentId = activity.attributes.tournamentId
        Task {
            for await data in activity.pushTokenUpdates {
                let token = data.map { String(format: "%02x", $0) }.joined()
                report(["activity": ["activityId": activity.id, "kind": "cup", "tournamentId": tournamentId, "token": token]])
            }
        }
        Task {
            for await state in activity.activityStateUpdates where state == .ended || state == .dismissed {
                report(["activity": ["activityId": activity.id, "ended": true]])
                break
            }
        }
    }

    /// Fire-and-forget call to the unauthenticated reportNativeTokens callable.
    /// Before the device is registered by the signed-in web layer the server
    /// ignores it; registerNativeDevice then sends the stored tokens anyway.
    private func report(_ fields: [String: Any]) {
        guard let url = URL(string: "\(functionsBase)/reportNativeTokens") else { return }
        var data = fields
        data["deviceId"] = deviceId
        data["deviceSecret"] = deviceSecret
        guard let body = try? JSONSerialization.data(withJSONObject: ["data": data]) else { return }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = body
        // Keep running briefly if iOS woke us in the background for a token.
        let task = UIApplication.shared.beginBackgroundTask(withName: "rowdy.report")
        URLSession.shared.dataTask(with: request) { _, _, error in
            if let error { NSLog("reportNativeTokens failed: %@", error.localizedDescription) }
            UIApplication.shared.endBackgroundTask(task)
        }.resume()
    }

    // MARK: Notification presentation and taps

    /// Show banners even while the app is open (the web layer's bell updates too).
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        [.banner, .list, .sound]
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        let info = response.notification.request.content.userInfo
        switch response.actionIdentifier {
        case NotificationActions.muteMatch:
            // Background action: the app doesn't open. The server stops match
            // alerts for this match on this phone.
            if let matchId = info["matchId"] as? String, !matchId.isEmpty { report(["muteMatchId": matchId]) }
        case NotificationActions.standings:
            await MainActor.run { self.open("/") }
        case NotificationActions.myMatch:
            await MainActor.run { self.open("/my-match") }
        default:
            guard let link = info["link"] as? String, link.hasPrefix("/") else { return }
            await MainActor.run { self.open(link) }
        }
    }

    @MainActor func open(_ link: String) {
        if let onOpenLink { onOpenLink(link) } else { pendingLink = link }
    }

    func takePendingLink() -> String? {
        defer { pendingLink = nil }
        return pendingLink
    }
}

/// Buttons shown when you press and hold a notification. The server picks the
/// category (aps.category) from the alert's link; see functions/src/messaging/apns.ts.
enum NotificationActions {
    static let matchCategory = "RC_MATCH"
    static let cupCategory = "RC_CUP"
    static let standings = "rc.standings"
    static let muteMatch = "rc.muteMatch"
    static let myMatch = "rc.myMatch"

    static var categories: Set<UNNotificationCategory> {
        let standings = UNNotificationAction(identifier: standings, title: "Standings", options: [.foreground],
                                             icon: UNNotificationActionIcon(systemImageName: "trophy"))
        let mute = UNNotificationAction(identifier: muteMatch, title: "Mute This Match", options: [.destructive],
                                        icon: UNNotificationActionIcon(systemImageName: "bell.slash"))
        let myMatch = UNNotificationAction(identifier: myMatch, title: "My Match", options: [.foreground],
                                           icon: UNNotificationActionIcon(systemImageName: "flag"))
        return [
            UNNotificationCategory(identifier: matchCategory, actions: [standings, mute], intentIdentifiers: []),
            UNNotificationCategory(identifier: cupCategory, actions: [myMatch, standings], intentIdentifiers: []),
        ]
    }
}
