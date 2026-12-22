import ActivityKit
import AppIntents
import SwiftUI
import WidgetKit

@main
struct RowdyWidgetBundle: WidgetBundle {
    var body: some Widget {
        RowdyScoreWidget()
        RowdyBoardWidget()
        RowdyLiveActivity()
        RowdyMatchLiveActivity()
        RowdyMyMatchControl()
        RowdyStandingsControl()
    }
}

// MARK: - Firestore REST (public-read rounds/matches; no sign-in needed)

enum FirestoreREST {
    static let base = "https://firestore.googleapis.com/v1/projects/rowdy-pwa/databases/(default)/documents"

    static func number(_ value: Any?) -> Double {
        guard let v = value as? [String: Any] else { return 0 }
        if let s = v["integerValue"] as? String { return Double(s) ?? 0 }
        if let d = v["doubleValue"] as? Double { return d }
        if let i = v["integerValue"] as? Int { return Double(i) }
        return 0
    }
    static func string(_ value: Any?) -> String? { (value as? [String: Any])?["stringValue"] as? String }
    static func bool(_ value: Any?) -> Bool { (value as? [String: Any])?["booleanValue"] as? Bool ?? false }
    static func map(_ value: Any?) -> [String: Any] {
        ((value as? [String: Any])?["mapValue"] as? [String: Any])?["fields"] as? [String: Any] ?? [:]
    }

    /// Sum every round's denormalized pointTotals (same as the app's Home).
    static func standings(tournamentId: String) async -> (pointsA: Double, pointsB: Double, liveA: Double, liveB: Double)? {
        guard let url = URL(string: "\(base):runQuery") else { return nil }
        let body: [String: Any] = ["structuredQuery": [
            "from": [["collectionId": "rounds"]],
            "where": ["fieldFilter": ["field": ["fieldPath": "tournamentId"], "op": "EQUAL", "value": ["stringValue": tournamentId]]],
            "select": ["fields": [["fieldPath": "pointTotals"]]],
        ]]
        var request = URLRequest(url: url, timeoutInterval: 10)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try? JSONSerialization.data(withJSONObject: body)
        guard let (data, response) = try? await URLSession.shared.data(for: request),
              (response as? HTTPURLResponse)?.statusCode == 200,
              let rows = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] else { return nil }
        var a = 0.0, b = 0.0, pa = 0.0, pb = 0.0
        for row in rows {
            guard let doc = row["document"] as? [String: Any], let fields = doc["fields"] as? [String: Any] else { continue }
            let pt = map(fields["pointTotals"])
            a += number(pt["teamAConfirmed"]); b += number(pt["teamBConfirmed"])
            pa += number(pt["teamAPending"]); pb += number(pt["teamBPending"])
        }
        return (a, b, a + pa, b + pb)
    }

    /// A match's live status line, from the viewer's side.
    static func matchStatus(matchId: String, myTeam: String) async -> (text: String, closed: Bool)? {
        let path = matchId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? matchId
        guard let url = URL(string: "\(base)/matches/\(path)?mask.fieldPaths=status&mask.fieldPaths=result") else { return nil }
        guard let (data, response) = try? await URLSession.shared.data(from: url),
              (response as? HTTPURLResponse)?.statusCode == 200,
              let doc = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let fields = doc["fields"] as? [String: Any] else { return nil }
        let status = map(fields["status"])
        let winner = string(map(fields["result"])["winner"])
        return MatchText.line(leader: string(status["leader"]), margin: Int(abs(number(status["margin"]))),
                              thru: Int(number(status["thru"])), closed: bool(status["closed"]),
                              winner: winner, myTeam: myTeam).map { ($0, bool(status["closed"])) }
    }
}

extension FirestoreREST {
    struct LiveStatus {
        let leader: String?
        let margin: Int
        let thru: Int
        let dormie: Bool
        let closed: Bool
        let winner: String?
    }

    /// Live status of every match in a round, keyed by match id.
    static func roundStatuses(roundId: String) async -> [String: LiveStatus]? {
        guard let url = URL(string: "\(base):runQuery") else { return nil }
        let body: [String: Any] = ["structuredQuery": [
            "from": [["collectionId": "matches"]],
            "where": ["fieldFilter": ["field": ["fieldPath": "roundId"], "op": "EQUAL", "value": ["stringValue": roundId]]],
            "select": ["fields": [["fieldPath": "status"], ["fieldPath": "result"]]],
        ]]
        var request = URLRequest(url: url, timeoutInterval: 10)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try? JSONSerialization.data(withJSONObject: body)
        guard let (data, response) = try? await URLSession.shared.data(for: request),
              (response as? HTTPURLResponse)?.statusCode == 200,
              let rows = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] else { return nil }
        var out: [String: LiveStatus] = [:]
        for row in rows {
            guard let doc = row["document"] as? [String: Any], let name = doc["name"] as? String else { continue }
            let fields = doc["fields"] as? [String: Any] ?? [:]
            let status = map(fields["status"])
            let id = String(name.split(separator: "/").last ?? "")
            out[id] = LiveStatus(leader: string(status["leader"]), margin: Int(abs(number(status["margin"]))),
                                 thru: Int(number(status["thru"])), dormie: bool(status["dormie"]),
                                 closed: bool(status["closed"]), winner: string(map(fields["result"])["winner"]))
        }
        return out
    }
}

/// Match status from one side's point of view: "2 UP thru 12", "Won 3&2".
enum MatchText {
    static func line(leader: String?, margin: Int, thru: Int, closed: Bool, winner: String?, myTeam: String) -> String? {
        if closed {
            guard let winner else { return "Final" }
            if winner == "AS" { return "Halved" }
            let result = thru >= 18 ? "\(margin) UP" : "\(margin)&\(18 - thru)"
            return winner == myTeam ? "Won \(result)" : "Lost \(result)"
        }
        guard thru > 0 else { return nil }
        guard let leader, margin > 0 else { return "All square thru \(thru)" }
        return "\(margin) \(leader == myTeam ? "UP" : "DN") thru \(thru)"
    }
}

// MARK: - Cup score widget (Home Screen + Lock Screen), follows you or a friend

/// A match from the followed player's side.
struct Followed: Hashable {
    let matchId: String
    let title: String          // "Round 2 · Match 3"
    let teeTime: Date?
    let teeTimeLabel: String?
    let teeDay: String?        // "Sat"
    let side: String           // followed player's team
    let partners: String
    let opponents: String
    var status: String?        // "2 UP thru 12"; nil until it starts
    var closed: Bool
}

extension WidgetData {
    /// id -> short name ("Bob", "Mike A.").
    var nameById: [String: String] {
        Dictionary((players ?? []).map { ($0.id, $0.name) }, uniquingKeysWith: { a, _ in a })
    }

    /// Every match the player is in, in round / match order, from their side.
    /// nil when this data predates the board fields (older app build).
    func followed(playerId: String) -> [Followed]? {
        guard let matches, let rounds else { return nil }
        let names = nameById
        let order = Dictionary(rounds.enumerated().map { ($1.id, $0) }, uniquingKeysWith: { a, _ in a })
        let roundName = Dictionary(rounds.map { ($0.id, $0.title.components(separatedBy: " · ").first ?? $0.title) },
                                   uniquingKeysWith: { a, _ in a })
        func join(_ ids: [String]) -> String { ids.map { names[$0] ?? "?" }.joined(separator: " & ") }
        return matches
            .filter { $0.teamA.contains(playerId) || $0.teamB.contains(playerId) }
            .sorted { (order[$0.roundId] ?? 0, $0.matchNumber ?? 0) < (order[$1.roundId] ?? 0, $1.matchNumber ?? 0) }
            .map { m in
                let side = m.teamA.contains(playerId) ? "teamA" : "teamB"
                let title = [roundName[m.roundId], m.matchNumber.map { "Match \($0)" }].compactMap { $0 }.joined(separator: " · ")
                return Followed(
                    matchId: m.matchId, title: title.isEmpty ? "Match" : title,
                    teeTime: m.teeTime.map { Date(timeIntervalSince1970: $0 / 1000) },
                    teeTimeLabel: m.teeTimeLabel, teeDay: m.teeDay, side: side,
                    partners: join(side == "teamA" ? m.teamA : m.teamB),
                    opponents: join(side == "teamA" ? m.teamB : m.teamA),
                    status: MatchText.line(leader: m.leader, margin: m.margin, thru: m.thru, closed: m.closed,
                                           winner: m.winner, myTeam: side),
                    closed: m.closed)
            }
    }

    /// The signed-in player's matches (falls back to the older myMatches list).
    var myFollowed: [Followed] {
        if let me = myPlayerId, let list = followed(playerId: me) { return list }
        return myMatches.map {
            Followed(matchId: $0.matchId, title: $0.title, teeTime: $0.teeTime.map { Date(timeIntervalSince1970: $0 / 1000) },
                     teeTimeLabel: $0.teeTimeLabel, teeDay: nil, side: $0.myTeam, partners: $0.partners,
                     opponents: $0.opponents, status: $0.status, closed: $0.closed)
        }
    }
}

struct ScoreEntry: TimelineEntry {
    let date: Date
    let data: WidgetData?
    /// The match to feature: in progress, else the next tee time, else the last result.
    let match: Followed?
    let matchLine: String?
    /// Followed player's name; nil when following yourself.
    var who: String? = nil
}

struct ScoreProvider: AppIntentTimelineProvider {
    func placeholder(in context: Context) -> ScoreEntry {
        ScoreEntry(date: .now, data: .sample, match: WidgetData.sample.myFollowed.first, matchLine: "2 UP thru 12")
    }

    func snapshot(for configuration: RowdyFollowIntent, in context: Context) async -> ScoreEntry {
        let data = RowdyShared.widgetData ?? .sample
        let (list, who) = Self.matches(data, configuration)
        let match = Self.feature(list, now: .now).match
        return ScoreEntry(date: .now, data: data, match: match, matchLine: match?.status, who: who)
    }

    func timeline(for configuration: RowdyFollowIntent, in context: Context) async -> Timeline<ScoreEntry> {
        guard var data = RowdyShared.widgetData else {
            return Timeline(entries: [ScoreEntry(date: .now, data: nil, match: nil, matchLine: nil)], policy: .after(.now.addingTimeInterval(3600)))
        }
        // Fresh standings even while the app is closed.
        if let s = await FirestoreREST.standings(tournamentId: data.tournamentId) {
            data = data.with(pointsA: s.pointsA, pointsB: s.pointsB, liveA: s.liveA, liveB: s.liveB)
        }
        let now = Date()
        let (list, who) = Self.matches(data, configuration)
        var (featured, underway) = Self.feature(list, now: now)
        if underway, let match = featured, let live = await FirestoreREST.matchStatus(matchId: match.matchId, myTeam: match.side) {
            featured?.status = live.text
            featured?.closed = live.closed
        }
        var entries = [ScoreEntry(date: now, data: data, match: featured, matchLine: featured?.status, who: who)]
        var refresh = now.addingTimeInterval(underway ? 15 * 60 : 60 * 60)
        if !underway, let next = featured, !next.closed, let tee = next.teeTime, tee > now {
            // Switch to the live countdown a day out, and to "on the course" at the tee time.
            let dayOut = tee.addingTimeInterval(-24 * 3600)
            if dayOut > now { entries.append(ScoreEntry(date: dayOut, data: data, match: next, matchLine: nil, who: who)) }
            entries.append(ScoreEntry(date: tee, data: data, match: next, matchLine: nil, who: who))
            refresh = min(refresh, tee.addingTimeInterval(10 * 60))
        }
        return Timeline(entries: entries, policy: .after(refresh))
    }

    /// The followed player's matches and display name (nil = you).
    private static func matches(_ data: WidgetData, _ configuration: RowdyFollowIntent) -> ([Followed], String?) {
        guard let player = configuration.player, player.id != FollowPlayerEntity.meId, player.id != data.myPlayerId else {
            return (data.myFollowed, nil)
        }
        return (data.followed(playerId: player.id) ?? [], data.nameById[player.id] ?? player.name)
    }

    /// In progress (has a status or its tee time has passed), else the next
    /// unfinished match, else the most recent result.
    private static func feature(_ list: [Followed], now: Date) -> (match: Followed?, underway: Bool) {
        let open = list.filter { !$0.closed }
        if let current = open.first(where: { $0.status != nil || ($0.teeTime.map { $0 <= now } ?? false) }) {
            return (current, true)
        }
        let next = open.min { ($0.teeTime ?? .distantFuture) < ($1.teeTime ?? .distantFuture) }
        return (next ?? list.last, false)
    }
}

extension WidgetData {
    static let sample = WidgetData(
        tournamentId: "", tournamentName: "Rowdy Cup", teamA: "Team A", teamB: "Team B", colorA: "", colorB: "",
        pointsA: 6.5, pointsB: 5.5, liveA: 7, liveB: 6, updatedAt: Date().timeIntervalSince1970 * 1000,
        myMatches: [.init(matchId: "", title: "Round 2 · Match 3", teeTime: nil, teeTimeLabel: "9:40 AM", myTeam: "teamA",
                          partners: "You & Partner", opponents: "Them & Them", status: "2 UP thru 12", closed: false)])

    func with(pointsA: Double, pointsB: Double, liveA: Double, liveB: Double) -> WidgetData {
        var copy = self
        copy.pointsA = pointsA; copy.pointsB = pointsB; copy.liveA = liveA; copy.liveB = liveB
        copy.updatedAt = Date().timeIntervalSince1970 * 1000
        return copy
    }
}

/// Tap-to-refresh on the widgets: WidgetKit reloads the timeline after it runs.
struct RefreshRowdyWidgetsIntent: AppIntent {
    static let title: LocalizedStringResource = "Refresh Rowdy Cup"
    static let isDiscoverable = false
    func perform() async throws -> some IntentResult { .result() }
}

/// Small "3:42 ↻" control in a widget's header.
struct RefreshButton: View {
    let date: Date
    var body: some View {
        Button(intent: RefreshRowdyWidgetsIntent()) {
            HStack(spacing: 3) {
                Text(date, style: .time).font(.system(size: 10)).monospacedDigit()
                Image(systemName: "arrow.clockwise").font(.system(size: 10, weight: .bold))
            }
            .opacity(0.6)
            .padding(.vertical, 2)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Refresh")
    }
}

let navy = Color(red: 0.07, green: 0.14, blue: 0.28)

struct ScoreWidgetView: View {
    @Environment(\.widgetFamily) private var family
    let entry: ScoreEntry

    var body: some View {
        Group {
            if let data = entry.data {
                switch family {
                case .accessoryInline:
                    Text("\(short(data.teamA)) \(rowdyPoints(data.liveA))–\(rowdyPoints(data.liveB)) \(short(data.teamB))")
                case .accessoryCircular:
                    VStack(spacing: 0) {
                        Text(rowdyPoints(data.liveA)).font(.headline).monospacedDigit()
                        Text(rowdyPoints(data.liveB)).font(.headline).monospacedDigit().opacity(0.7)
                    }
                case .accessoryRectangular:
                    VStack(alignment: .leading, spacing: 1) {
                        Text("\(short(data.teamA)) \(rowdyPoints(data.liveA)) – \(rowdyPoints(data.liveB)) \(short(data.teamB))")
                            .font(.headline).lineLimit(1).minimumScaleFactor(0.7)
                        matchLines(compact: true)
                    }
                case .systemMedium:
                    HStack(spacing: 14) {
                        score(data, footer: false)
                        if entry.match != nil {
                            Divider().overlay(.white.opacity(0.3))
                            matchLines(compact: false).frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                default:
                    score(data, footer: true)
                }
            } else {
                VStack(spacing: 4) {
                    Text("Rowdy Cup").font(.headline)
                    Text("Open the app and sign in").font(.caption).opacity(0.8)
                }
            }
        }
        .widgetURL(URL(string: entry.match.map { "rowdycup://match/\($0.matchId)" } ?? "rowdycup://standings"))
        .containerBackground(for: .widget) { navy }
    }

    private func short(_ name: String) -> String {
        name.split(separator: " ").first.map(String.init) ?? name
    }

    /// Countdown within a day ("Tee in 1:24:10"), otherwise the day and time.
    private func upcomingTee(_ match: Followed) -> Date? {
        guard !match.closed, match.status == nil, let tee = match.teeTime, tee > entry.date else { return nil }
        return tee
    }
    private func isSoon(_ tee: Date) -> Bool { tee.timeIntervalSince(entry.date) <= 24 * 3600 }

    @ViewBuilder private func teeText(_ match: Followed, _ tee: Date) -> some View {
        if isSoon(tee) {
            Text("Tee in \(tee, style: .timer)").monospacedDigit()
        } else {
            Text(["Tee", match.teeDay, match.teeTimeLabel].compactMap { $0 }.joined(separator: " "))
        }
    }

    private func score(_ data: WidgetData, footer: Bool) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 4) {
                Text(data.tournamentName.uppercased()).font(.caption2).bold().lineLimit(1).minimumScaleFactor(0.7).opacity(0.8)
                Spacer(minLength: 2)
                RefreshButton(date: entry.date)
            }
            Spacer(minLength: 0)
            teamRow(data.teamA, data.liveA, Color(rowdyHex: data.colorA) ?? .white)
            teamRow(data.teamB, data.liveB, Color(rowdyHex: data.colorB) ?? .white)
            Spacer(minLength: 0)
            if footer, let match = entry.match, let tee = upcomingTee(match), isSoon(tee) {
                teeText(match, tee).font(.caption2).bold().lineLimit(1).opacity(0.85)
            } else if footer, let match = entry.match, !match.closed, let line = entry.matchLine {
                Text("\(entry.who ?? "You"): \(line)").font(.caption2).bold().lineLimit(1).minimumScaleFactor(0.8).opacity(0.85)
            } else if data.liveA != data.pointsA || data.liveB != data.pointsB {
                Text("Final pts \(rowdyPoints(data.pointsA))–\(rowdyPoints(data.pointsB))").font(.caption2).opacity(0.7)
            }
        }
        .foregroundStyle(.white)
    }

    private func teamRow(_ name: String, _ points: Double, _ color: Color) -> some View {
        HStack {
            RoundedRectangle(cornerRadius: 2).fill(color).frame(width: 4, height: 22)
            Text(name).font(.subheadline).lineLimit(1).minimumScaleFactor(0.7)
            Spacer(minLength: 4)
            Text(rowdyPoints(points)).font(.title2).bold().monospacedDigit()
        }
    }

    @ViewBuilder private func headline(_ match: Followed) -> some View {
        if let tee = upcomingTee(match) {
            teeText(match, tee)
        } else {
            Text(entry.matchLine ?? match.title)
        }
    }

    @ViewBuilder private func matchLines(compact: Bool) -> some View {
        if let match = entry.match {
            if compact {
                HStack(spacing: 3) {
                    if let who = entry.who { Text("\(who):").bold() }
                    headline(match)
                }
                .font(.caption).lineLimit(1)
                Text("vs \(match.opponents)").font(.caption2).lineLimit(1).opacity(0.8)
            } else {
                VStack(alignment: .leading, spacing: 4) {
                    Text(entry.who.map { "\($0.uppercased())'S MATCH" } ?? "YOUR MATCH").font(.caption2).bold().opacity(0.7)
                    headline(match).font(.headline).lineLimit(1).minimumScaleFactor(0.7)
                    if let tee = upcomingTee(match), !isSoon(tee) {
                        Text("Starts in \(tee, style: .relative)").font(.caption2).lineLimit(1).opacity(0.75)
                    }
                    Text(match.title).font(.caption).lineLimit(1).opacity(0.85)
                    if entry.who != nil {
                        Text("\(match.partners) vs \(match.opponents)").font(.caption).lineLimit(2).opacity(0.85)
                    } else {
                        Text("vs \(match.opponents)").font(.caption).lineLimit(2).opacity(0.85)
                    }
                }
                .foregroundStyle(.white)
            }
        } else if compact {
            Text(entry.who.map { "No match for \($0)" } ?? "No match scheduled").font(.caption2).opacity(0.8)
        }
    }
}

struct RowdyScoreWidget: Widget {
    var body: some WidgetConfiguration {
        AppIntentConfiguration(kind: RowdyShared.widgetKind, intent: RowdyFollowIntent.self, provider: ScoreProvider()) { entry in
            ScoreWidgetView(entry: entry)
        }
        .configurationDisplayName("Rowdy Cup")
        .description("The Cup score, plus your match — or a friend's — with a tee-time countdown. Long-press → Edit Widget to choose who to follow.")
        .supportedFamilies([.systemSmall, .systemMedium, .accessoryRectangular, .accessoryInline, .accessoryCircular])
    }
}

// MARK: - "My match" Live Activity

/// Everything the match activity shows, from the viewer's side.
private struct MatchModel {
    let a: RowdyMatchAttributes
    let s: RowdyMatchAttributes.ContentState

    var isMineA: Bool { a.myTeam == "teamA" }
    var myColor: Color { (isMineA ? Color(rowdyHex: a.colorA) : Color(rowdyHex: a.colorB)) ?? .white }
    var theirColor: Color { (isMineA ? Color(rowdyHex: a.colorB) : Color(rowdyHex: a.colorA)) ?? .gray }
    var myPlayers: String { isMineA ? a.teamAPlayers : a.teamBPlayers }
    var theirPlayers: String { isMineA ? a.teamBPlayers : a.teamAPlayers }
    var myTeamName: String { isMineA ? a.teamAName : a.teamBName }
    var theirTeamName: String { isMineA ? a.teamBName : a.teamAName }

    var leading: Bool? {
        guard let leader = s.leader, s.margin > 0 else { return nil }
        return leader == a.myTeam
    }
    /// Green when up / won, red when down / lost, white when level.
    var tint: Color {
        if s.closed {
            guard let w = s.winner, w != "AS" else { return .white }
            return w == a.myTeam ? .green : .red
        }
        guard let up = leading else { return .white }
        return up ? .green : .red
    }

    /// "3&2", "1 UP" — the closing margin for a finished match.
    private var result: String { s.thru >= 18 ? "\(s.margin) UP" : "\(s.margin)&\(18 - s.thru)" }

    /// Big status: "2 UP", "3 DN", "AS", "WON 3&2", "LOST 1 UP", "HALVED".
    var status: String {
        if s.closed {
            guard let w = s.winner else { return "FINAL" }
            if w == "AS" { return "HALVED" }
            return (w == a.myTeam ? "WON " : "LOST ") + result
        }
        guard s.thru > 0 else { return "AS" }
        guard let up = leading else { return "AS" }
        return "\(s.margin) \(up ? "UP" : "DN")"
    }
    /// Minimal bubble: "2UP", "3DN", "AS", "W", "L", "½".
    var tiny: String {
        if s.closed {
            guard let w = s.winner else { return "F" }
            return w == "AS" ? "½" : (w == a.myTeam ? "W" : "L")
        }
        guard let up = leading else { return "AS" }
        return "\(s.margin)\(up ? "UP" : "DN")"
    }
    /// "Thru 9", "Final", "Not started".
    var progress: String {
        if s.closed { return s.thru >= 18 ? "Final" : "Final · \(s.thru)" }
        return s.thru > 0 ? "Thru \(s.thru)" : "Not started"
    }
    var dormie: Bool { s.dormie && !s.closed }

    var nextLine: String? {
        guard !s.closed, let hole = s.nextHole else { return nil }
        if let par = s.nextPar { return "Next: #\(hole) · Par \(par)" }
        return "Next: #\(hole)"
    }
    var cupLine: String? {
        guard let ca = s.cupA, let cb = s.cupB else { return nil }
        let mine = isMineA ? ca : cb, theirs = isMineA ? cb : ca
        return "Cup: \(myTeamName) \(pts(mine))–\(pts(theirs))"
    }
    private func pts(_ v: Double) -> String {
        v == v.rounded() ? String(Int(v)) : String(format: "%.1f", v)
    }

    /// 18 slots from the viewer's side: true won, false lost, nil halved; unplayed = absent.
    var holeMarks: [Bool??] {
        let chars = Array(s.holes ?? "")
        return (0..<18).map { i -> Bool?? in
            guard i < chars.count else { return .none }
            switch chars[i] {
            case "A": return .some(isMineA)
            case "B": return .some(!isMineA)
            default: return .some(nil)
            }
        }
    }
    var hasHoles: Bool { !(s.holes ?? "").isEmpty }
}

/// 18 dots: green won, red lost, grey halved, outline still to play.
private struct HoleDots: View {
    let marks: [Bool??]
    var body: some View {
        HStack(spacing: 3) {
            ForEach(0..<marks.count, id: \.self) { i in
                Group {
                    switch marks[i] {
                    case .none: Circle().strokeBorder(.white.opacity(0.35), lineWidth: 1)
                    case .some(.some(true)): Circle().fill(.green)
                    case .some(.some(false)): Circle().fill(.red)
                    case .some(.none): Circle().fill(.white.opacity(0.45))
                    }
                }
                .frame(width: 8, height: 8)
                .padding(.leading, i == 9 ? 4 : 0) // gap between the nines
            }
        }
    }
}

/// Dynamic Island compact-leading: a ring in the viewer's team color that fills
/// as the round goes (thru / 18), holes played inside; a check once it's final.
private struct ProgressRing: View {
    let thru: Int
    let closed: Bool
    let color: Color

    var body: some View {
        let fraction = closed ? 1 : min(max(Double(thru) / 18, 0), 1)
        ZStack {
            Circle().stroke(color.opacity(0.25), lineWidth: 2.5)
            Circle()
                .trim(from: 0, to: fraction)
                .stroke(color, style: StrokeStyle(lineWidth: 2.5, lineCap: .round))
                .rotationEffect(.degrees(-90))
            if closed {
                Image(systemName: "checkmark").font(.system(size: 9, weight: .heavy))
            } else {
                Text(thru > 0 ? "\(thru)" : "–")
                    .font(.system(size: 10, weight: .bold, design: .rounded)).monospacedDigit()
                    .minimumScaleFactor(0.6)
            }
        }
        .frame(width: 22, height: 22)
        .padding(.leading, 2)
        .accessibilityLabel(closed ? "Final" : (thru > 0 ? "Thru \(thru)" : "Not started"))
    }
}

/// Lock Screen / banner layout.
private struct MatchActivityView: View {
    let m: MatchModel

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(m.a.title).font(.caption).bold().opacity(0.8)
                Spacer()
                if m.dormie { Text("DORMIE").font(.caption2).bold().foregroundStyle(.orange) }
                Text(m.progress).font(.caption).bold().opacity(0.8)
            }
            HStack(alignment: .firstTextBaseline) {
                RoundedRectangle(cornerRadius: 2).fill(m.myColor).frame(width: 4, height: 18)
                Text(m.myPlayers).font(.subheadline).bold().lineLimit(1)
                Spacer(minLength: 8)
                Text(m.status).font(.title3).bold().foregroundStyle(m.tint).lineLimit(1).minimumScaleFactor(0.7)
            }
            HStack(alignment: .firstTextBaseline) {
                RoundedRectangle(cornerRadius: 2).fill(m.theirColor).frame(width: 4, height: 14)
                Text("vs \(m.theirPlayers)").font(.caption).lineLimit(1).opacity(0.85)
            }
            if m.hasHoles { HoleDots(marks: m.holeMarks).padding(.top, 2) }
            let footer = [m.nextLine, m.cupLine].compactMap { $0 }
            if !footer.isEmpty {
                Text(footer.joined(separator: "   ")).font(.caption2).opacity(0.75).lineLimit(1).minimumScaleFactor(0.8)
            }
        }
        .padding()
    }
}

struct RowdyMatchLiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: RowdyMatchAttributes.self) { context in
            MatchActivityView(m: MatchModel(a: context.attributes, s: context.state))
                .activityBackgroundTint(navy)
                .activitySystemActionForegroundColor(.white)
                .foregroundStyle(.white)
                .widgetURL(URL(string: "rowdycup://match/\(context.attributes.matchId)"))
        } dynamicIsland: { context in
            let m = MatchModel(a: context.attributes, s: context.state)
            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 4) {
                            Circle().fill(m.myColor).frame(width: 8, height: 8)
                            Text(m.myPlayers).font(.caption).bold().lineLimit(1).minimumScaleFactor(0.7)
                        }
                        Text(m.myTeamName).font(.caption2).opacity(0.7).lineLimit(1)
                    }
                    .padding(.leading, 4)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    VStack(alignment: .trailing, spacing: 2) {
                        HStack(spacing: 4) {
                            Text(m.theirPlayers).font(.caption).bold().lineLimit(1).minimumScaleFactor(0.7)
                            Circle().fill(m.theirColor).frame(width: 8, height: 8)
                        }
                        Text(m.theirTeamName).font(.caption2).opacity(0.7).lineLimit(1)
                    }
                    .padding(.trailing, 4)
                }
                DynamicIslandExpandedRegion(.center) {
                    VStack(spacing: 0) {
                        Text(m.status).font(.title2).bold().foregroundStyle(m.tint)
                            .lineLimit(1).minimumScaleFactor(0.6)
                        if m.dormie { Text("DORMIE").font(.caption2).bold().foregroundStyle(.orange) }
                    }
                }
                DynamicIslandExpandedRegion(.bottom) {
                    VStack(spacing: 6) {
                        if m.hasHoles { HoleDots(marks: m.holeMarks) }
                        Text(([m.progress, m.a.title, m.nextLine].compactMap { $0 }).joined(separator: " · "))
                            .font(.caption2).opacity(0.8).lineLimit(1).minimumScaleFactor(0.7)
                        if let cup = m.cupLine {
                            Text(cup).font(.caption2).bold().opacity(0.8).lineLimit(1).minimumScaleFactor(0.7)
                        }
                    }
                }
            } compactLeading: {
                ProgressRing(thru: m.s.thru, closed: m.s.closed, color: m.myColor)
            } compactTrailing: {
                Text(m.s.closed ? m.tiny == "½" ? "HALVED" : (m.tiny == "W" ? "WON" : "LOST") : m.status)
                    .font(.caption).bold().foregroundStyle(m.tint)
                    .lineLimit(1).minimumScaleFactor(0.6)
            } minimal: {
                Text(m.tiny).font(.caption2).bold().foregroundStyle(m.tint)
                    .lineLimit(1).minimumScaleFactor(0.5)
            }
            .widgetURL(URL(string: "rowdycup://match/\(context.attributes.matchId)"))
        }
    }
}
