import UIKit
import Capacitor

class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }

        window = UIWindow(windowScene: windowScene)
        window?.rootViewController = RowdyViewController()
        window?.makeKeyAndVisible()

        SceneDelegateProxy.shared.scene(scene, willConnectTo: session, options: connectionOptions)

        // Cold launch from a Home Screen quick action or a universal link.
        if let item = connectionOptions.shortcutItem { _ = QuickActions.handle(item) }
        for activity in connectionOptions.userActivities { openUniversalLink(activity) }
    }

    func windowScene(_ windowScene: UIWindowScene, performActionFor shortcutItem: UIApplicationShortcutItem,
                     completionHandler: @escaping (Bool) -> Void) {
        completionHandler(QuickActions.handle(shortcutItem))
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        SceneDelegateProxy.shared.scene(scene, openURLContexts: URLContexts)
    }

    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        SceneDelegateProxy.shared.scene(scene, continue: userActivity)
        openUniversalLink(userActivity)
    }

    /// https://app.rowdycup.com/<path> opened from Messages, Mail, etc.: show that
    /// page in the app. (Paths the app doesn't claim are excluded in the
    /// apple-app-site-association file, so iOS never routes them here.)
    private func openUniversalLink(_ activity: NSUserActivity) {
        guard activity.activityType == NSUserActivityTypeBrowsingWeb,
              let link = UniversalLinks.path(for: activity.webpageURL) else { return }
        Task { @MainActor in RowdyPush.shared.open(link) }
    }
}

enum UniversalLinks {
    static let host = "app.rowdycup.com"

    /// Pure: the in-app path for a universal link, or nil if it isn't ours.
    static func path(for url: URL?) -> String? {
        guard let url, url.scheme == "https", url.host?.lowercased() == host else { return nil }
        var components = URLComponents(url: url, resolvingAgainstBaseURL: false)
        components?.scheme = nil
        components?.host = nil
        let path = components?.string ?? "/"
        return path.hasPrefix("/") ? path : "/" + path
    }
}

/// Home Screen quick actions (press and hold the app icon). The items are static,
/// in Info.plist (UIApplicationShortcutItems); each type maps to an in-app path.
/// "/my-match" is resolved by the web layer to your live or next match.
enum QuickActions {
    static let links: [String: String] = [
        "com.rowdycup.app.myMatch": "/my-match",
        "com.rowdycup.app.standings": "/",
        "com.rowdycup.app.picks": "/sportsbook",
    ]

    static func handle(_ item: UIApplicationShortcutItem) -> Bool {
        guard let link = links[item.type] else { return false }
        Task { @MainActor in RowdyPush.shared.open(link) }
        return true
    }
}
