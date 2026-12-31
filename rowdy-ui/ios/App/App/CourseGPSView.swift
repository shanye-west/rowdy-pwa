import CoreLocation
import MapKit
import SwiftUI

/// Full-screen hole map with live yardages. See docs/IOS-APP.md, "Course GPS".
struct CourseGPSView: View {
    let course: CourseMap
    let close: () -> Void

    @State private var gps = CourseLocation()
    @State private var index = 0
    /// True once the opening hole is settled: found by GPS, or picked by hand.
    @State private var holeChosen = false
    @State private var target: GeoPoint?
    @State private var camera: MapCameraPosition = .automatic
    /// Changes as the map moves, so the labels follow it.
    @State private var mapMoved = 0
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.openURL) private var openURL

    private static let farYards = 3520.0 // 2 miles
    private static let weakMeters = 20.0

    private var hole: CourseHole { course.holes[index] }

    private enum Fix { case denied, approximate, waiting, far, weak(Int), good }

    private var fix: Fix {
        if gps.status == .denied || gps.status == .restricted { return .denied }
        if gps.isApproximate { return .approximate }
        guard let location = gps.location else { return .waiting }
        if course.nearestHole(to: GeoPoint(location)).yards > Self.farYards { return .far }
        if location.horizontalAccuracy > Self.weakMeters {
            return .weak(Int((location.horizontalAccuracy / 0.9144).rounded()))
        }
        return .good
    }

    /// The player's position when it's usable for yardages.
    private var player: GeoPoint? {
        switch fix {
        case .good, .weak: return gps.location.map(GeoPoint.init)
        default: return nil
        }
    }

    var body: some View {
        map
            .safeAreaInset(edge: .top, spacing: 0) { header }
            .safeAreaInset(edge: .bottom, spacing: 0) { panel }
            .background(Color.black)
            .onAppear { gps.start(); frameHole() }
            .onDisappear { gps.stop() }
            .onChange(of: scenePhase) { _, phase in
                if phase == .active { gps.start() } else if phase == .background { gps.stop() }
            }
            .onChange(of: gps.location) { openNearestHole() }
    }

    // MARK: Map

    private var map: some View {
        MapReader { proxy in
            Map(position: $camera) {
                MapPolygon(coordinates: hole.green.map(\.coordinate))
                    .foregroundStyle(.green.opacity(0.25))
                    .stroke(.white, lineWidth: 2)
                ForEach(Array(hole.bunkers.enumerated()), id: \.offset) { _, bunker in
                    MapPolygon(coordinates: bunker.map(\.coordinate))
                        .foregroundStyle(.yellow.opacity(0.15)).stroke(.yellow, lineWidth: 1)
                }
                ForEach(Array(hole.canyonEdges.enumerated()), id: \.offset) { _, edge in
                    MapPolyline(coordinates: edge.map(\.coordinate)).stroke(.red, lineWidth: 2)
                }
                if let target {
                    MapPolyline(coordinates: [(player ?? hole.tee).coordinate, target.coordinate, hole.center.coordinate])
                        .stroke(.white, lineWidth: 2)
                    Annotation("", coordinate: target.coordinate) {
                        Image(systemName: "scope").font(.title.bold()).foregroundStyle(.yellow).shadow(radius: 2)
                            .accessibilityLabel("Target")
                    }
                } else {
                    MapPolyline(coordinates: hole.line.map(\.coordinate)).stroke(.white.opacity(0.7), lineWidth: 2)
                }
                if player != nil { UserAnnotation() }
            }
            .mapStyle(.imagery(elevation: .flat))
            .mapControlVisibility(.hidden)
            .onMapCameraChange(frequency: .continuous) { _ in mapMoved &+= 1 }
            .onTapGesture { point in
                if let coordinate = proxy.convert(point, from: .local) {
                    target = GeoPoint(lat: coordinate.latitude, lon: coordinate.longitude)
                }
            }
            .overlay { GeometryReader { area in labels(proxy, area.size, mapMoved) }.allowsHitTesting(false) }
        }
    }

    // MARK: Labels on the map

    private struct Wanted { let text: String; let spoken: String; let at: CGPoint; let place: MapLabels.Place; let color: Color }

    /// Distances drawn on the map: on the measuring lines, at each bunker
    /// (front–back), and at both edges of a canyon carry.
    private func labels(_ proxy: MapProxy, _ size: CGSize, _: Int) -> some View {
        let origin = player ?? hole.tee
        let spot = { (p: GeoPoint) in proxy.convert(p.coordinate, to: .local) }
        var wanted: [Wanted] = []
        if let target {
            for (a, b, name) in [(origin, target, "to target"), (target, hole.center, "target to center")] {
                if let p = spot(a), let q = spot(b) {
                    let yards = Self.format(a.distance(to: b))
                    wanted.append(Wanted(text: yards, spoken: "\(yards) yards \(name)",
                                         at: CGPoint(x: (p.x + q.x) / 2, y: (p.y + q.y) / 2), place: .centered, color: .white))
                }
            }
        }
        for carry in hole.carries where carry.count == 2 {
            for (edge, name) in zip(carry, ["front", "back"]) where hole.isAhead(edge, of: origin) {
                guard let p = spot(edge) else { continue }
                let yards = Self.format(origin.distance(to: edge))
                wanted.append(Wanted(text: yards, spoken: "Canyon \(name), \(yards) yards", at: p, place: .right, color: .red))
            }
        }
        for bunker in hole.bunkers {
            let middle = CourseHole.centroid(of: bunker)
            guard hole.isAhead(middle, of: origin), let p = spot(middle) else { continue }
            let yards = CourseHole.bunkerYards(bunker, from: origin)
            let front = Self.format(yards.front ?? 0), back = Self.format(yards.back)
            wanted.append(Wanted(text: "\(front)–\(back)", spoken: "Bunker, \(front) to \(back) yards", at: p,
                                 place: hole.isLeft(middle) ? .left : .right, color: .yellow))
        }
        // Keep labels off the green itself.
        let outline = hole.green.compactMap(spot)
        let green = outline.reduce(CGRect.null) { $0.union(CGRect(origin: $1, size: .zero)) }
        let frames = MapLabels.layout(wanted.map { ($0.at, $0.text.count, $0.place) }, in: size, avoiding: [green])
        return ZStack(alignment: .topLeading) {
            ForEach(Array(zip(wanted, frames).enumerated()), id: \.offset) { _, item in
                let (label, frame) = item
                if let frame {
                    if label.place != .centered {
                        Path { $0.move(to: label.at); $0.addLine(to: CGPoint(x: frame.midX, y: frame.midY)) }
                            .stroke(label.color.opacity(0.8), lineWidth: 1)
                    }
                    Text(label.text).font(.system(size: label.place == .centered ? 17 : 12, weight: .bold, design: .rounded)).monospacedDigit()
                        .foregroundStyle(label.color == .red ? .white : .black)
                        .frame(width: frame.width, height: frame.height)
                        .background(label.color, in: RoundedRectangle(cornerRadius: 5))
                        .position(x: frame.midX, y: frame.midY)
                        .accessibilityLabel(label.spoken)
                }
            }
        }
    }

    /// Tee at the bottom, green at the top, whole hole in view.
    private func frameHole() {
        let green = hole.center
        let d = green.yards(from: hole.tee)
        let middle = hole.tee.offset(x: d.x / 2, y: d.y / 2)
        let meters = (hypot(d.x, d.y) + 60) * 0.9144 // room for the bunkers around the green
        camera = .camera(MapCamera(centerCoordinate: middle.coordinate, distance: meters * 3.5,
                                   heading: hole.tee.bearing(to: green), pitch: 0))
    }

    private func show(_ newIndex: Int) {
        index = (newIndex + course.holes.count) % course.holes.count
        target = nil
        withAnimation { frameHole() }
    }

    /// Only for the opening hole. After that, holes change by hand.
    private func openNearestHole() {
        guard !holeChosen, case .good = fix, let player else { return }
        holeChosen = true
        let nearest = course.nearestHole(to: player).index
        if nearest != index { show(nearest) }
    }

    // MARK: Header

    private var header: some View {
        HStack {
            stepButton("chevron.left", "Previous hole", -1)
            Spacer()
            VStack(spacing: 0) {
                Text("Hole \(hole.number)").font(.title2.bold())
                Text("Par \(hole.par) · \(course.name)").font(.caption).foregroundStyle(.secondary)
            }
            .accessibilityElement(children: .combine)
            Spacer()
            stepButton("chevron.right", "Next hole", 1)
            Button(action: close) { icon("xmark") }.accessibilityLabel("Close")
        }
        .padding(.horizontal, 8).padding(.vertical, 4)
        .background(.black)
    }

    private func stepButton(_ name: String, _ label: String, _ step: Int) -> some View {
        Button { holeChosen = true; show(index + step) } label: { icon(name) }.accessibilityLabel(label)
    }
    private func icon(_ name: String) -> some View {
        Image(systemName: name).font(.title3.bold()).foregroundStyle(.white).frame(width: 44, height: 44).contentShape(Rectangle())
    }

    // MARK: Yardages

    private var panel: some View {
        let origin = player ?? hole.tee
        let yards = hole.yardages(from: origin)
        return VStack(spacing: 8) {
            notice
            HStack(alignment: .lastTextBaseline) {
                number("Front", yards.front, size: 34)
                number("Center", yards.center, size: 60)
                number("Back", yards.back, size: 34)
            }
            if let target {
                HStack {
                    Text("\(Self.format(origin.distance(to: target))) to target · \(Self.format(target.distance(to: hole.center))) to center")
                        .font(.headline).foregroundStyle(.yellow)
                    Button("Clear") { self.target = nil }.font(.headline).frame(minWidth: 44, minHeight: 44)
                }
            } else {
                Text("Tap the map to measure").font(.subheadline).foregroundStyle(.secondary).frame(minHeight: 44)
            }
            Link("Map data © OpenStreetMap contributors", destination: URL(string: "https://www.openstreetmap.org/copyright")!)
                .font(.caption2).foregroundStyle(.secondary)
        }
        .padding(.horizontal).padding(.top, 10).padding(.bottom, 4)
        .frame(maxWidth: .infinity)
        .background(.black)
    }

    private func number(_ label: String, _ yards: Double?, size: CGFloat) -> some View {
        VStack(spacing: 0) {
            Text(yards.map(Self.format) ?? "–").font(.system(size: size, weight: .bold, design: .rounded)).monospacedDigit()
                .lineLimit(1).minimumScaleFactor(0.6)
            Text(label).font(.subheadline).foregroundStyle(.secondary)
        }
        .foregroundStyle(.white)
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(label), \(yards.map { Self.format($0) + " yards" } ?? "not available")")
    }

    @ViewBuilder private var notice: some View {
        switch fix {
        case .denied: settingsNotice("Location is off. Showing yardages from the tee.")
        case .approximate: settingsNotice("Precise Location is off. Showing yardages from the tee.")
        case .waiting: message("Finding you… Showing yardages from the tee.")
        case .far: message("You're not at the course. Showing yardages from the tee.")
        case .weak(let yards): message("Weak GPS signal: could be off by \(yards) yards.")
        case .good: EmptyView()
        }
    }
    private func message(_ text: String) -> some View {
        Text(text).font(.subheadline).foregroundStyle(.orange).multilineTextAlignment(.center)
    }
    private func settingsNotice(_ text: String) -> some View {
        VStack(spacing: 0) {
            message(text)
            Button("Open Settings") {
                if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
            }
            .font(.subheadline.bold()).frame(minHeight: 44)
        }
    }

    private static func format(_ yards: Double) -> String { String(Int(yards.rounded())) }
}

private extension GeoPoint {
    init(_ location: CLLocation) { self.init(lat: location.coordinate.latitude, lon: location.coordinate.longitude) }
    var coordinate: CLLocationCoordinate2D { CLLocationCoordinate2D(latitude: lat, longitude: lon) }
}
