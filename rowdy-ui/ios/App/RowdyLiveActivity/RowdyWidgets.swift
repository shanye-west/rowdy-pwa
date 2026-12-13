import ActivityKit
import SwiftUI
import WidgetKit

@main
struct RowdyWidgetBundle: WidgetBundle {
    var body: some Widget {
        RowdyScoreWidget()
        RowdyLiveActivity()
        RowdyMatchLiveActivity()
    }
}

// MARK: - Firestore REST (public-read rounds/matches; no sign-in needed)

private enum FirestoreREST {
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

// MARK: - Cup score widget (Home Screen + Lock Screen)

struct ScoreEntry: TimelineEntry {
    let date: Date
    let data: WidgetData?
    /// The match to feature: in progress, else the next tee time.
    let match: WidgetData.MyMatch?
    let matchLine: String?
}

struct ScoreProvider: TimelineProvider {
    func placeholder(in context: Context) -> ScoreEntry { ScoreEntry(date: .now, data: .sample, match: nil, matchLine: nil) }

    func getSnapshot(in context: Context, completion: @escaping (ScoreEntry) -> Void) {
        completion(ScoreEntry(date: .now, data: RowdyShared.widgetData ?? .sample, match: nil, matchLine: nil))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<ScoreEntry>) -> Void) {
        Task {
            guard var data = RowdyShared.widgetData else {
                completion(Timeline(entries: [ScoreEntry(date: .now, data: nil, match: nil, matchLine: nil)], policy: .after(.now.addingTimeInterval(3600))))
                return
            }
            // Fresh standings even while the app is closed.
            if let s = await FirestoreREST.standings(tournamentId: data.tournamentId) {
                data = data.with(pointsA: s.pointsA, pointsB: s.pointsB, liveA: s.liveA, liveB: s.liveB)
            }
            let now = Date()
            let upcoming = data.myMatches.filter { !$0.closed }
            // Started = has a status, or the tee time has passed.
            let current = upcoming.first { $0.status != nil || ($0.teeTime.map { Date(timeIntervalSince1970: $0 / 1000) <= now } ?? false) }
            var line: String?
            var featured = current ?? upcoming.min { ($0.teeTime ?? .infinity) < ($1.teeTime ?? .infinity) }
            if let match = current, let live = await FirestoreREST.matchStatus(matchId: match.matchId, myTeam: match.myTeam) {
                line = live.text
                if live.closed { featured = match }
            }
            var entries = [ScoreEntry(date: now, data: data, match: featured, matchLine: line ?? featured?.status)]
            // Flip to "on the course" at the next tee time without waiting for a refresh.
            if current == nil, let next = featured, let tee = next.teeTime {
                let at = Date(timeIntervalSince1970: tee / 1000)
                if at > now { entries.append(ScoreEntry(date: at, data: data, match: next, matchLine: nil)) }
            }
            // Refresh often while a match is underway, otherwise hourly.
            let refresh = now.addingTimeInterval(current != nil ? 15 * 60 : 60 * 60)
            completion(Timeline(entries: entries, policy: .after(refresh)))
        }
    }
}

extension WidgetData {
    static let sample = WidgetData(
        tournamentId: "", tournamentName: "Rowdy Cup", teamA: "Team A", teamB: "Team B", colorA: "", colorB: "",
        pointsA: 6.5, pointsB: 5.5, liveA: 7, liveB: 6, updatedAt: Date().timeIntervalSince1970 * 1000,
        myMatches: [.init(matchId: "", title: "Round 2 · Match 3", teeTime: nil, teeTimeLabel: "9:40 AM", myTeam: "teamA",
                          partners: "You & Partner", opponents: "Them & Them", status: "2 UP thru 12", closed: false)])

    func with(pointsA: Double, pointsB: Double, liveA: Double, liveB: Double) -> WidgetData {
        WidgetData(tournamentId: tournamentId, tournamentName: tournamentName, teamA: teamA, teamB: teamB, colorA: colorA,
                   colorB: colorB, pointsA: pointsA, pointsB: pointsB, liveA: liveA, liveB: liveB,
                   updatedAt: Date().timeIntervalSince1970 * 1000, myMatches: myMatches)
    }
}

private let navy = Color(red: 0.07, green: 0.14, blue: 0.28)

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
                        score(data)
                        if entry.match != nil {
                            Divider().overlay(.white.opacity(0.3))
                            matchLines(compact: false).frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                default:
                    score(data)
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

    private func score(_ data: WidgetData) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(data.tournamentName.uppercased()).font(.caption2).bold().lineLimit(1).opacity(0.8)
            Spacer(minLength: 0)
            teamRow(data.teamA, data.liveA, Color(rowdyHex: data.colorA) ?? .white)
            teamRow(data.teamB, data.liveB, Color(rowdyHex: data.colorB) ?? .white)
            Spacer(minLength: 0)
            if data.liveA != data.pointsA || data.liveB != data.pointsB {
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

    @ViewBuilder private func matchLines(compact: Bool) -> some View {
        if let match = entry.match {
            let headline = entry.matchLine
                ?? match.teeTimeLabel.map { "Tee \($0)" }
                ?? match.title
            if compact {
                Text(headline).font(.caption).lineLimit(1)
                Text("vs \(match.opponents)").font(.caption2).lineLimit(1).opacity(0.8)
            } else {
                VStack(alignment: .leading, spacing: 4) {
                    Text("YOUR MATCH").font(.caption2).bold().opacity(0.7)
                    Text(headline).font(.headline).lineLimit(1).minimumScaleFactor(0.7)
                    Text(match.title).font(.caption).lineLimit(1).opacity(0.85)
                    Text("vs \(match.opponents)").font(.caption).lineLimit(2).opacity(0.85)
                }
                .foregroundStyle(.white)
            }
        } else if compact {
            Text("No match scheduled").font(.caption2).opacity(0.8)
        }
    }
}

struct RowdyScoreWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: RowdyShared.widgetKind, provider: ScoreProvider()) { entry in
            ScoreWidgetView(entry: entry)
        }
        .configurationDisplayName("Rowdy Cup")
        .description("The Cup score, plus your match and next tee time.")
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
