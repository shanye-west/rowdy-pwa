import AppIntents
import Foundation

/// App intents that open a screen in the app. Compiled into BOTH the app and the
/// widget extension: Control Center / Lock Screen controls live in the extension,
/// but because `openAppWhenRun` is set the system runs `perform()` in the app,
/// where `RowdyIntentRouter.open` hands the path to the web view (same route as a
/// notification tap). They also show up in Shortcuts and on the Action button.
enum RowdyIntentRouter {
    /// Set by the app at launch; nil inside the widget extension.
    @MainActor static var open: ((String) -> Void)?
}

struct OpenMyMatchIntent: AppIntent {
    static let title: LocalizedStringResource = "Open My Match"
    static let description = IntentDescription("Opens the scorecard for your live or next match.")
    static let openAppWhenRun = true

    @MainActor func perform() async throws -> some IntentResult {
        RowdyIntentRouter.open?("/my-match")
        return .result()
    }
}

struct OpenStandingsIntent: AppIntent {
    static let title: LocalizedStringResource = "Open Rowdy Cup Standings"
    static let description = IntentDescription("Opens the Cup standings.")
    static let openAppWhenRun = true

    @MainActor func perform() async throws -> some IntentResult {
        RowdyIntentRouter.open?("/")
        return .result()
    }
}
