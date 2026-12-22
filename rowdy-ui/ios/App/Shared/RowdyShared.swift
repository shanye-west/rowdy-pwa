import Foundation
#if canImport(SwiftUI)
import SwiftUI
#endif

/// Data the app shares with its widgets through the App Group container.
/// Written by the app (RowdyNative.saveWidget), read by the widget extension.
enum RowdyShared {
    static let appGroup = "group.com.rowdycup.app"
    static let widgetKey = "rowdy.widget.v1"
    static let widgetKind = "RowdyScoreWidget"

    static var defaults: UserDefaults { UserDefaults(suiteName: appGroup) ?? .standard }

    static var widgetData: WidgetData? {
        get { defaults.data(forKey: widgetKey).flatMap { try? JSONDecoder().decode(WidgetData.self, from: $0) } }
        set {
            if let value = newValue, let data = try? JSONEncoder().encode(value) { defaults.set(data, forKey: widgetKey) }
            else { defaults.removeObject(forKey: widgetKey) }
        }
    }
}

/// Mirrors rowdy-ui/src/native/widgetData.ts; keep the keys in sync.
struct WidgetData: Codable, Hashable {
    struct MyMatch: Codable, Hashable {
        let matchId: String
        let title: String          // "Round 2 · Match 3"
        let teeTime: Double?       // epoch ms
        let teeTimeLabel: String?  // "9:40 AM" (venue wall clock)
        let myTeam: String         // "teamA" | "teamB"
        let partners: String       // "Shane & Bob"
        let opponents: String      // "Alex & Garret"
        let status: String?        // "2 UP thru 12", "Won 3&2", nil if not started
        let closed: Bool
    }
    let tournamentId: String
    let tournamentName: String
    let teamA: String
    let teamB: String
    let colorA: String
    let colorB: String
    var pointsA: Double            // confirmed
    var pointsB: Double
    var liveA: Double              // confirmed + in-progress
    var liveB: Double
    var updatedAt: Double          // epoch ms
    let myMatches: [MyMatch]

    // Round Board + "Follow" widgets. Optional so data saved by older builds still decodes.
    struct Round: Codable, Hashable {
        let id: String
        let title: String          // "Round 2 · Singles"
    }
    struct Player: Codable, Hashable {
        let id: String
        let name: String           // "Bob" / "Mike A."
        let fullName: String
    }
    struct BoardMatch: Codable, Hashable {
        let matchId: String
        let roundId: String
        let matchNumber: Int?
        let teeTime: Double?       // epoch ms
        let teeTimeLabel: String?
        let teeDay: String?        // "Sat"
        let teamA: [String]        // playerIds
        let teamB: [String]
        var leader: String?        // "teamA" | "teamB"
        var margin: Int
        var thru: Int
        var dormie: Bool
        var closed: Bool
        var winner: String?        // "teamA" | "teamB" | "AS"
    }
    var myPlayerId: String?
    var rounds: [Round]?
    var matches: [BoardMatch]?
    var players: [Player]?
}

func rowdyPoints(_ value: Double) -> String {
    value.rounded() == value ? String(Int(value)) : String(format: "%.1f", value)
}

#if canImport(SwiftUI)
extension Color {
    /// "#rrggbb" -> Color; nil for anything else.
    init?(rowdyHex: String) {
        let hex = rowdyHex.trimmingCharacters(in: .whitespaces).replacingOccurrences(of: "#", with: "")
        guard hex.count == 6, let value = Int(hex, radix: 16) else { return nil }
        self.init(red: Double((value >> 16) & 0xff) / 255, green: Double((value >> 8) & 0xff) / 255, blue: Double(value & 0xff) / 255)
    }
}
#endif
