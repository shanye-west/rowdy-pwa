import ActivityKit
import Foundation

/// Lock Screen / Dynamic Island content. Field names match the server's
/// LiveActivitySnapshot (functions/src/messaging/apns.ts); keep them in sync.
struct RowdySnapshot: Codable, Hashable {
    let tournamentId: String
    let tournamentName: String
    let teamA: String
    let teamB: String
    /// Confirmed points (closed matches).
    let pointsA: Double
    let pointsB: Double
    /// Epoch milliseconds.
    let updatedAt: Double
    /// Confirmed + projected from matches in progress (server pushes only).
    var liveA: Double? = nil
    var liveB: Double? = nil
    /// e.g. "Round 2 · Live" (server pushes only).
    var status: String? = nil
    var date: Date { Date(timeIntervalSince1970: updatedAt / 1000) }
    var displayA: Double { liveA ?? pointsA }
    var displayB: Double { liveB ?? pointsB }
}
struct RowdyAttributes: ActivityAttributes {
    struct ContentState: Codable, Hashable { let snapshot: RowdySnapshot }
    let tournamentId: String
}
