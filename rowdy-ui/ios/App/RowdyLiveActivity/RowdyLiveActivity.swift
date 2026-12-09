import ActivityKit
import WidgetKit
import SwiftUI

private func points(_ value: Double) -> String {
    value.rounded() == value ? String(Int(value)) : String(format: "%.1f", value)
}

struct StandingsView: View {
    let snapshot: RowdySnapshot
    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(snapshot.tournamentName).font(.headline).lineLimit(1)
                Spacer()
                if let status = snapshot.status {
                    Text(status).font(.caption).bold().opacity(0.85)
                }
            }
            HStack(alignment: .firstTextBaseline) {
                Text(snapshot.teamA).font(.subheadline).lineLimit(1)
                Spacer(minLength: 8)
                Text(points(snapshot.displayA)).font(.title).bold().monospacedDigit()
                Text("–").font(.title2)
                Text(points(snapshot.displayB)).font(.title).bold().monospacedDigit()
                Spacer(minLength: 8)
                Text(snapshot.teamB).font(.subheadline).lineLimit(1)
            }
            HStack {
                if snapshot.liveA != nil {
                    Text("Confirmed \(points(snapshot.pointsA))–\(points(snapshot.pointsB))")
                }
                Spacer()
                Text(snapshot.date, style: .relative) + Text(" ago")
            }.font(.caption2).opacity(0.75)
        }.padding()
    }
}

@main
struct RowdyLiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: RowdyAttributes.self) { context in
            StandingsView(snapshot: context.state.snapshot)
                .activityBackgroundTint(Color(red: 0.07, green: 0.14, blue: 0.28))
                .activitySystemActionForegroundColor(.white)
                .foregroundStyle(.white)
                .widgetURL(URL(string: "rowdycup://standings"))
        } dynamicIsland: { context in
            let s = context.state.snapshot
            return DynamicIsland {
                DynamicIslandExpandedRegion(.center) { StandingsView(snapshot: s) }
            } compactLeading: {
                Text(points(s.displayA)).bold().monospacedDigit()
            } compactTrailing: {
                Text(points(s.displayB)).bold().monospacedDigit()
            } minimal: {
                Text("\(points(s.displayA))–\(points(s.displayB))").font(.caption2).monospacedDigit()
            }.widgetURL(URL(string: "rowdycup://standings"))
        }
    }
}
