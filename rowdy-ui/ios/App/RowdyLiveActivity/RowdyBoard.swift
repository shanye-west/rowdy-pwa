import AppIntents
import SwiftUI
import WidgetKit

// MARK: - "Follow" configuration (Edit Widget → Follow: Me / any player)

struct FollowPlayerEntity: AppEntity {
    static let meId = "me"
    static let me = FollowPlayerEntity(id: meId, name: "Me")

    let id: String
    let name: String

    static let typeDisplayRepresentation: TypeDisplayRepresentation = "Player"
    static let defaultQuery = FollowPlayerQuery()
    var displayRepresentation: DisplayRepresentation { DisplayRepresentation(title: "\(name)") }
}

struct FollowPlayerQuery: EntityQuery {
    /// "Me", then everyone in this tournament's matches (from the app's last save).
    private func all() -> [FollowPlayerEntity] {
        let data = RowdyShared.widgetData
        let others = (data?.players ?? [])
            .filter { $0.id != data?.myPlayerId }
            .map { FollowPlayerEntity(id: $0.id, name: $0.fullName) }
        return [.me] + others
    }
    // A player who isn't in the current tournament resolves to nothing, so the widget falls back to "Me".
    func entities(for identifiers: [String]) async throws -> [FollowPlayerEntity] {
        all().filter { identifiers.contains($0.id) }
    }
    func suggestedEntities() async throws -> [FollowPlayerEntity] { all() }
    func defaultResult() async -> FollowPlayerEntity? { .me }
}

struct RowdyFollowIntent: WidgetConfigurationIntent {
    static let title: LocalizedStringResource = "Follow"
    static let description = IntentDescription("Choose whose match the widget shows.")

    @Parameter(title: "Follow")
    var player: FollowPlayerEntity?

    init() {}
}

// MARK: - Round Board (large): every match in the current round, live

struct BoardEntry: TimelineEntry {
    let date: Date
    let data: WidgetData?
    let round: WidgetData.Round?
    let matches: [WidgetData.BoardMatch]
}

struct BoardProvider: TimelineProvider {
    func placeholder(in context: Context) -> BoardEntry { BoardEntry.sample }

    func getSnapshot(in context: Context, completion: @escaping (BoardEntry) -> Void) {
        guard let data = RowdyShared.widgetData, data.matches?.isEmpty == false else { return completion(.sample) }
        let round = Self.featuredRound(data, now: .now)
        completion(BoardEntry(date: .now, data: data, round: round, matches: Self.matches(data, round)))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<BoardEntry>) -> Void) {
        Task {
            guard var data = RowdyShared.widgetData else {
                return completion(Timeline(entries: [BoardEntry(date: .now, data: nil, round: nil, matches: [])],
                                           policy: .after(.now.addingTimeInterval(3600))))
            }
            if let s = await FirestoreREST.standings(tournamentId: data.tournamentId) {
                data = data.with(pointsA: s.pointsA, pointsB: s.pointsB, liveA: s.liveA, liveB: s.liveB)
            }
            let now = Date()
            // Refresh the featured round live; if that shows it has just finished,
            // move on to the next round once.
            var round = Self.featuredRound(data, now: now)
            var refreshed = Set<String>()
            while let r = round, !refreshed.contains(r.id), refreshed.count < 2 {
                refreshed.insert(r.id)
                if let live = await FirestoreREST.roundStatuses(roundId: r.id) { data = Self.apply(live, to: data) }
                round = Self.featuredRound(data, now: now)
            }
            let matches = Self.matches(data, round)
            var entries = [BoardEntry(date: now, data: data, round: round, matches: matches)]
            let underway = matches.contains { !$0.closed && ($0.thru > 0 || ($0.teeTime.map { Self.date($0) <= now } ?? false)) }
            var refresh = now.addingTimeInterval(underway ? 15 * 60 : 60 * 60)
            // Pick up the first tee time without waiting a full hour.
            if let firstTee = matches.filter({ !$0.closed && $0.thru == 0 }).compactMap({ $0.teeTime.map(Self.date) }).filter({ $0 > now }).min() {
                entries.append(BoardEntry(date: firstTee, data: data, round: round, matches: matches))
                refresh = min(refresh, firstTee.addingTimeInterval(10 * 60))
            }
            completion(Timeline(entries: entries, policy: .after(refresh)))
        }
    }

    static func date(_ ms: Double) -> Date { Date(timeIntervalSince1970: ms / 1000) }

    /// The round being played; else the next one with unfinished matches; else the last.
    static func featuredRound(_ data: WidgetData, now: Date) -> WidgetData.Round? {
        guard let rounds = data.rounds, let matches = data.matches else { return nil }
        let byRound = Dictionary(grouping: matches, by: \.roundId)
        func started(_ m: WidgetData.BoardMatch) -> Bool { m.thru > 0 || (m.teeTime.map { date($0) <= now } ?? false) }
        return rounds.first { (byRound[$0.id] ?? []).contains { !$0.closed && started($0) } }
            ?? rounds.first { (byRound[$0.id] ?? []).contains { !$0.closed } }
            ?? rounds.last
    }

    static func matches(_ data: WidgetData, _ round: WidgetData.Round?) -> [WidgetData.BoardMatch] {
        guard let round else { return [] }
        return (data.matches ?? []).filter { $0.roundId == round.id }.sorted { ($0.matchNumber ?? 0) < ($1.matchNumber ?? 0) }
    }

    static func apply(_ live: [String: FirestoreREST.LiveStatus], to data: WidgetData) -> WidgetData {
        var copy = data
        copy.matches = data.matches?.map { m in
            guard let s = live[m.matchId] else { return m }
            var m = m
            m.leader = s.leader; m.margin = s.margin; m.thru = s.thru
            m.dormie = s.dormie; m.closed = s.closed; m.winner = s.winner
            return m
        }
        return copy
    }
}

extension BoardEntry {
    static var sample: BoardEntry {
        let players: [WidgetData.Player] = ["Shane", "Bob", "Alex", "Garret", "Mike", "Jared", "Adam", "Robby"]
            .map { .init(id: $0, name: $0, fullName: $0) }
        func m(_ n: Int, _ a: [String], _ b: [String], leader: String?, margin: Int, thru: Int, closed: Bool = false, winner: String? = nil) -> WidgetData.BoardMatch {
            .init(matchId: "\(n)", roundId: "r", matchNumber: n, teeTime: nil, teeTimeLabel: "9:\(n)0 AM", teeDay: nil,
                  teamA: a, teamB: b, leader: leader, margin: margin, thru: thru, dormie: false, closed: closed, winner: winner)
        }
        let matches = [
            m(1, ["Shane", "Bob"], ["Alex", "Garret"], leader: "teamA", margin: 3, thru: 16, closed: true, winner: "teamA"),
            m(2, ["Mike", "Jared"], ["Adam", "Robby"], leader: "teamB", margin: 1, thru: 11),
            m(3, ["Alex", "Bob"], ["Shane", "Mike"], leader: nil, margin: 0, thru: 8),
            m(4, ["Garret", "Robby"], ["Jared", "Adam"], leader: nil, margin: 0, thru: 0),
        ]
        var data = WidgetData.sample
        data.players = players
        data.rounds = [.init(id: "r", title: "Round 2 · 2-Man Best Ball")]
        data.matches = matches
        return BoardEntry(date: .now, data: data, round: data.rounds?.first, matches: matches)
    }
}

struct BoardWidgetView: View {
    let entry: BoardEntry

    var body: some View {
        Group {
            if let data = entry.data, let round = entry.round, !entry.matches.isEmpty {
                board(data, round)
            } else {
                VStack(spacing: 4) {
                    Text(entry.data?.tournamentName ?? "Rowdy Cup").font(.headline)
                    Text(entry.data == nil ? "Open the app and sign in" : "No pairings yet").font(.caption).opacity(0.8)
                }
                .foregroundStyle(.white)
            }
        }
        .widgetURL(URL(string: "rowdycup://standings"))
        .containerBackground(for: .widget) { navy }
    }

    private func board(_ data: WidgetData, _ round: WidgetData.Round) -> some View {
        let colorA = Color(rowdyHex: data.colorA) ?? .blue
        let colorB = Color(rowdyHex: data.colorB) ?? .red
        let names = data.nameById
        let maxRows = 12
        let rows = Array(entry.matches.prefix(maxRows))
        let font: Font = rows.count <= 6 ? .subheadline : rows.count <= 9 ? .caption : .caption2
        return VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .top) {
                VStack(alignment: .leading, spacing: 1) {
                    Text(data.tournamentName.uppercased()).font(.caption2).bold().opacity(0.7).lineLimit(1)
                    Text(round.title).font(.headline).lineLimit(1).minimumScaleFactor(0.7)
                }
                Spacer(minLength: 4)
                RefreshButton(date: entry.date)
            }
            HStack(spacing: 6) {
                RoundedRectangle(cornerRadius: 2).fill(colorA).frame(width: 4, height: 20)
                Text(data.teamA).font(.subheadline).bold().lineLimit(1).minimumScaleFactor(0.6)
                Spacer(minLength: 4)
                Text("\(rowdyPoints(data.liveA)) – \(rowdyPoints(data.liveB))").font(.title3).bold().monospacedDigit()
                Spacer(minLength: 4)
                Text(data.teamB).font(.subheadline).bold().lineLimit(1).minimumScaleFactor(0.6)
                RoundedRectangle(cornerRadius: 2).fill(colorB).frame(width: 4, height: 20)
            }
            Divider().overlay(.white.opacity(0.25))
            VStack(spacing: rows.count > 9 ? 2 : 4) {
                ForEach(rows, id: \.matchId) { m in
                    Link(destination: URL(string: "rowdycup://match/\(m.matchId)")!) {
                        row(m, names: names, colorA: colorA, colorB: colorB, mine: data.myPlayerId.map { m.teamA.contains($0) || m.teamB.contains($0) } ?? false)
                            .font(font)
                    }
                }
            }
            Spacer(minLength: 0)
            if entry.matches.count > maxRows {
                Text("+\(entry.matches.count - maxRows) more").font(.caption2).opacity(0.6)
            }
        }
        .foregroundStyle(.white)
    }

    private func row(_ m: WidgetData.BoardMatch, names: [String: String], colorA: Color, colorB: Color, mine: Bool) -> some View {
        let aAhead = (m.closed ? m.winner : (m.margin > 0 ? m.leader : nil)) == "teamA"
        let bAhead = (m.closed ? m.winner : (m.margin > 0 ? m.leader : nil)) == "teamB"
        return HStack(spacing: 6) {
            Text(m.teamA.map { names[$0] ?? "?" }.joined(separator: " & "))
                .fontWeight(aAhead ? .bold : .regular).opacity(bAhead ? 0.6 : 1)
                .lineLimit(1).minimumScaleFactor(0.7)
                .frame(maxWidth: .infinity, alignment: .leading)
            pill(m, colorA: colorA, colorB: colorB)
            Text(m.teamB.map { names[$0] ?? "?" }.joined(separator: " & "))
                .fontWeight(bAhead ? .bold : .regular).opacity(aAhead ? 0.6 : 1)
                .lineLimit(1).minimumScaleFactor(0.7)
                .frame(maxWidth: .infinity, alignment: .trailing)
        }
        .padding(.horizontal, 4)
        .padding(.vertical, 1)
        .background(RoundedRectangle(cornerRadius: 5).fill(.white.opacity(mine ? 0.12 : 0)))
    }

    /// "2 UP · 12" in the leader's color, "AS · 8" grey, "3&2" / "½" when final, tee time before it starts.
    private func pill(_ m: WidgetData.BoardMatch, colorA: Color, colorB: Color) -> some View {
        let text: String
        var fill: Color = .white.opacity(0.14)
        if m.closed {
            if let w = m.winner, w != "AS" {
                text = m.thru >= 18 ? "\(m.margin) UP" : "\(m.margin)&\(18 - m.thru)"
                fill = w == "teamA" ? colorA : colorB
            } else {
                text = m.winner == "AS" ? "½" : "Final"
            }
        } else if m.thru == 0 {
            text = m.teeTimeLabel ?? "—"
        } else if let leader = m.leader, m.margin > 0 {
            text = "\(m.margin) UP · \(m.thru)"
            fill = leader == "teamA" ? colorA : colorB
        } else {
            text = "AS · \(m.thru)"
        }
        return Text(text)
            .bold().monospacedDigit().lineLimit(1).minimumScaleFactor(0.6)
            .padding(.horizontal, 6).padding(.vertical, 2)
            .frame(width: 74)
            .background(Capsule().fill(fill))
            .overlay(Capsule().strokeBorder(.white.opacity(m.closed ? 0.5 : 0), lineWidth: 1))
    }
}

struct RowdyBoardWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "RowdyRoundBoard", provider: BoardProvider()) { entry in
            BoardWidgetView(entry: entry)
        }
        .configurationDisplayName("Round Board")
        .description("Every match in the current round, live — like the board at the 18th green.")
        .supportedFamilies([.systemLarge, .systemExtraLarge])
    }
}

// MARK: - Control Center / Lock Screen controls

struct RowdyMyMatchControl: ControlWidget {
    var body: some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: "com.rowdycup.app.control.myMatch") {
            ControlWidgetButton(action: OpenMyMatchIntent()) {
                Label("My Match", systemImage: "figure.golf")
            }
        }
        .displayName("My Match")
        .description("Open the scorecard for your live or next match.")
    }
}

struct RowdyStandingsControl: ControlWidget {
    var body: some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: "com.rowdycup.app.control.standings") {
            ControlWidgetButton(action: OpenStandingsIntent()) {
                Label("Cup Standings", systemImage: "trophy.fill")
            }
        }
        .displayName("Cup Standings")
        .description("Open the Rowdy Cup standings.")
    }
}
