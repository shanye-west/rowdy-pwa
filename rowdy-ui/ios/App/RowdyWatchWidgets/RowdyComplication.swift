import SwiftUI
import WidgetKit

// Apple Watch complication: the active tournament's Cup score on the watch face.
// It reads Firestore's public REST API directly (tournaments + rounds are
// public-read), so it stays current without the iPhone or the watch app open.

@main
struct RowdyWatchWidgetBundle: WidgetBundle {
    var body: some Widget {
        RowdyCupComplication()
    }
}

struct CupScore: Equatable {
    let tournamentName: String
    let teamA: String
    let teamB: String
    let colorA: String
    let colorB: String
    let pointsA: Double     // confirmed + in-progress, like the iPhone widget
    let pointsB: Double

    static let sample = CupScore(tournamentName: "Rowdy Cup", teamA: "Aviators", teamB: "Producers",
                                 colorA: "#1e3a8a", colorB: "#be123c", pointsA: 7.5, pointsB: 6.5)
}

struct CupEntry: TimelineEntry {
    let date: Date
    let score: CupScore?
}

// MARK: - Data

private enum CupREST {
    static let base = "https://firestore.googleapis.com/v1/projects/rowdy-pwa/databases/(default)/documents"
    static let cacheKey = "rowdy.complication.v1"

    static func number(_ value: Any?) -> Double {
        guard let v = value as? [String: Any] else { return 0 }
        if let s = v["integerValue"] as? String { return Double(s) ?? 0 }
        if let d = v["doubleValue"] as? Double { return d }
        return 0
    }
    static func string(_ value: Any?) -> String { (value as? [String: Any])?["stringValue"] as? String ?? "" }
    static func map(_ value: Any?) -> [String: Any] {
        ((value as? [String: Any])?["mapValue"] as? [String: Any])?["fields"] as? [String: Any] ?? [:]
    }

    static func query(_ structuredQuery: [String: Any]) async -> [[String: Any]]? {
        guard let url = URL(string: "\(base):runQuery") else { return nil }
        var request = URLRequest(url: url, timeoutInterval: 10)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try? JSONSerialization.data(withJSONObject: ["structuredQuery": structuredQuery])
        guard let (data, response) = try? await URLSession.shared.data(for: request),
              (response as? HTTPURLResponse)?.statusCode == 200,
              let rows = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] else { return nil }
        return rows.compactMap { $0["document"] as? [String: Any] }
    }

    static func fetch() async -> CupScore? {
        guard let tournaments = await query([
            "from": [["collectionId": "tournaments"]],
            "where": ["fieldFilter": ["field": ["fieldPath": "active"], "op": "EQUAL", "value": ["booleanValue": true]]],
            "select": ["fields": [["fieldPath": "name"], ["fieldPath": "teamA.name"], ["fieldPath": "teamA.color"],
                                   ["fieldPath": "teamB.name"], ["fieldPath": "teamB.color"]]],
            "limit": 1,
        ]), let tournament = tournaments.first,
              let name = tournament["name"] as? String,
              let tournamentId = name.split(separator: "/").last.map(String.init),
              let fields = tournament["fields"] as? [String: Any] else { return nil }

        guard let rounds = await query([
            "from": [["collectionId": "rounds"]],
            "where": ["fieldFilter": ["field": ["fieldPath": "tournamentId"], "op": "EQUAL", "value": ["stringValue": tournamentId]]],
            "select": ["fields": [["fieldPath": "pointTotals"]]],
        ]) else { return nil }

        var a = 0.0, b = 0.0
        for round in rounds {
            let pt = map((round["fields"] as? [String: Any])?["pointTotals"])
            a += number(pt["teamAConfirmed"]) + number(pt["teamAPending"])
            b += number(pt["teamBConfirmed"]) + number(pt["teamBPending"])
        }
        let teamA = map(fields["teamA"]), teamB = map(fields["teamB"])
        return CupScore(tournamentName: string(fields["name"]),
                        teamA: string(teamA["name"]), teamB: string(teamB["name"]),
                        colorA: string(teamA["color"]), colorB: string(teamB["color"]),
                        pointsA: a, pointsB: b)
    }

    // Last good score, so the face keeps showing something when offline.
    static var cached: CupScore? {
        get {
            guard let d = UserDefaults.standard.dictionary(forKey: cacheKey) else { return nil }
            return CupScore(tournamentName: d["n"] as? String ?? "", teamA: d["a"] as? String ?? "",
                            teamB: d["b"] as? String ?? "", colorA: d["ca"] as? String ?? "",
                            colorB: d["cb"] as? String ?? "", pointsA: d["pa"] as? Double ?? 0,
                            pointsB: d["pb"] as? Double ?? 0)
        }
        set {
            guard let s = newValue else { UserDefaults.standard.removeObject(forKey: cacheKey); return }
            UserDefaults.standard.set(["n": s.tournamentName, "a": s.teamA, "b": s.teamB, "ca": s.colorA,
                                       "cb": s.colorB, "pa": s.pointsA, "pb": s.pointsB], forKey: cacheKey)
        }
    }
}

struct CupProvider: TimelineProvider {
    func placeholder(in context: Context) -> CupEntry { CupEntry(date: .now, score: .sample) }

    func getSnapshot(in context: Context, completion: @escaping (CupEntry) -> Void) {
        if context.isPreview { completion(CupEntry(date: .now, score: .sample)); return }
        completion(CupEntry(date: .now, score: CupREST.cached ?? .sample))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<CupEntry>) -> Void) {
        Task {
            let fresh = await CupREST.fetch()
            if let fresh { CupREST.cached = fresh }
            let entry = CupEntry(date: .now, score: fresh ?? CupREST.cached)
            // watchOS budgets refreshes; every 15 minutes keeps it current during play.
            completion(Timeline(entries: [entry], policy: .after(.now.addingTimeInterval(15 * 60))))
        }
    }
}

// MARK: - Views

private func pts(_ value: Double) -> String {
    value.rounded() == value ? String(Int(value)) : String(format: "%.1f", value)
}

private func initials(_ name: String) -> String {
    let words = name.split(separator: " ")
    if words.count >= 2 { return words.prefix(2).compactMap { $0.first }.map(String.init).joined().uppercased() }
    return String(name.prefix(3)).uppercased()
}

private extension Color {
    init(hex: String, fallback: Color) {
        let h = hex.replacingOccurrences(of: "#", with: "")
        guard h.count == 6, let v = Int(h, radix: 16) else { self = fallback; return }
        self = Color(red: Double((v >> 16) & 0xff) / 255, green: Double((v >> 8) & 0xff) / 255, blue: Double(v & 0xff) / 255)
    }
}

struct CupComplicationView: View {
    @Environment(\.widgetFamily) private var family
    let entry: CupEntry

    var body: some View {
        Group {
            if let s = entry.score {
                switch family {
                case .accessoryCircular: circular(s)
                case .accessoryRectangular: rectangular(s)
                case .accessoryInline: Text("\(initials(s.teamA)) \(pts(s.pointsA)) – \(pts(s.pointsB)) \(initials(s.teamB))")
                case .accessoryCorner: corner(s)
                default: circular(s)
                }
            } else {
                switch family {
                case .accessoryInline: Text("Rowdy Cup")
                default: Text("RC").font(.headline.bold())
                }
            }
        }
        .containerBackground(.clear, for: .widget)
    }

    private func circular(_ s: CupScore) -> some View {
        let total = max(s.pointsA + s.pointsB, 1)
        return Gauge(value: s.pointsA, in: 0...total) {
            Text("RC")
        } currentValueLabel: {
            VStack(spacing: -2) {
                Text(pts(s.pointsA)).font(.system(size: 15, weight: .bold)).monospacedDigit()
                Text(pts(s.pointsB)).font(.system(size: 11, weight: .semibold)).monospacedDigit().opacity(0.75)
            }
        }
        .gaugeStyle(.accessoryCircularCapacity)
        .tint(Color(hex: s.colorA, fallback: .blue))
    }

    private func rectangular(_ s: CupScore) -> some View {
        VStack(alignment: .leading, spacing: 1) {
            Text(s.tournamentName.isEmpty ? "Rowdy Cup" : s.tournamentName)
                .font(.caption2).bold().lineLimit(1).widgetAccentable()
            row(s.teamA, s.pointsA, Color(hex: s.colorA, fallback: .blue))
            row(s.teamB, s.pointsB, Color(hex: s.colorB, fallback: .red))
        }
    }

    private func row(_ name: String, _ points: Double, _ color: Color) -> some View {
        HStack(spacing: 4) {
            Circle().fill(color).frame(width: 6, height: 6)
            Text(name).font(.caption).lineLimit(1).minimumScaleFactor(0.7)
            Spacer(minLength: 2)
            Text(pts(points)).font(.headline).monospacedDigit()
        }
    }

    private func corner(_ s: CupScore) -> some View {
        Text("\(pts(s.pointsA))–\(pts(s.pointsB))")
            .font(.headline).monospacedDigit()
            .widgetLabel { Text("\(initials(s.teamA)) v \(initials(s.teamB))") }
    }
}

struct RowdyCupComplication: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "RowdyCupComplication", provider: CupProvider()) { entry in
            CupComplicationView(entry: entry)
        }
        .configurationDisplayName("Cup Score")
        .description("The live Rowdy Cup team score.")
        .supportedFamilies([.accessoryCircular, .accessoryRectangular, .accessoryInline, .accessoryCorner])
    }
}
