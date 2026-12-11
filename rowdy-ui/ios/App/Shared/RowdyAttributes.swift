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

/// "My match" Live Activity. Field names match the server's
/// MatchActivityAttributes / MatchActivityState (functions/src/messaging/nativePush.ts).
struct RowdyMatchAttributes: ActivityAttributes {
    struct ContentState: Codable, Hashable {
        let leader: String?      // "teamA" | "teamB" | nil (all square)
        let margin: Int
        let thru: Int
        let dormie: Bool
        let closed: Bool
        let winner: String?      // "teamA" | "teamB" | "AS" | nil
        let updatedAt: Double    // epoch ms
        // Optional extras (server 2026-12-11+); absent from older pushes.
        let holes: String?       // one char per played hole, team A's side: "A" | "B" | "H"
        let nextHole: Int?
        let nextPar: Int?
        let cupA: Double?        // live Cup score (confirmed + in progress)
        let cupB: Double?
    }
    let matchId: String
    let tournamentId: String
    let title: String            // "Round 2 · Match 3"
    let myTeam: String           // "teamA" | "teamB"
    let teamAName: String
    let teamBName: String
    let teamAPlayers: String     // "Shane & Bob"
    let teamBPlayers: String
    let colorA: String           // "#rrggbb" or ""
    let colorB: String
}
