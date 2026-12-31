import Foundation

/// A bundled course map (CourseMaps/<id>.json). Geometry © OpenStreetMap contributors (ODbL).
struct CourseMap: Decodable {
    let id: String
    let name: String
    let holes: [CourseHole]

    static func load(id: String, bundle: Bundle = .main) -> CourseMap? {
        guard id.range(of: "^[a-z0-9-]+$", options: .regularExpression) != nil,
              let url = bundle.url(forResource: id, withExtension: "json"),
              let data = try? Data(contentsOf: url),
              let map = try? JSONDecoder().decode(CourseMap.self, from: data),
              !map.holes.isEmpty, map.holes.allSatisfy({ $0.line.count >= 2 && $0.green.count >= 4 }) else { return nil }
        return map
    }

    /// Index of the hole whose playing line passes closest to a point, and how far away it is.
    func nearestHole(to point: GeoPoint) -> (index: Int, yards: Double) {
        var best = (index: 0, yards: Double.infinity)
        for (index, hole) in holes.enumerated() {
            let yards = hole.yardsFromLine(point)
            if yards < best.yards { best = (index, yards) }
        }
        return best
    }
}

struct CourseHole: Decodable {
    let number: Int
    let par: Int
    /// Playing line, tee first, green last.
    let line: [GeoPoint]
    /// Closed outline of the green (first point == last point).
    let green: [GeoPoint]
    /// Closed outlines of the bunkers in play on this hole.
    var bunkers: [[GeoPoint]] = []
    /// Where the playing line enters and leaves a canyon: [front, back].
    var carries: [[GeoPoint]] = []
    /// Canyon edges running near the hole, for drawing only.
    var canyonEdges: [[GeoPoint]] = []

    var tee: GeoPoint { line[0] }

    /// Area centroid of the green.
    var center: GeoPoint { Self.centroid(of: green) }

    static func centroid(of outline: [GeoPoint]) -> GeoPoint {
        let origin = outline[0]
        let points = outline.map { $0.yards(from: origin) }
        var area = 0.0, x = 0.0, y = 0.0
        for (a, b) in zip(points, points.dropFirst()) {
            let cross = a.x * b.y - b.x * a.y
            area += cross; x += (a.x + b.x) * cross; y += (a.y + b.y) * cross
        }
        guard abs(area) > 0.001 else { return origin }
        return origin.offset(x: x / (3 * area), y: y / (3 * area))
    }

    func yardsFromLine(_ point: GeoPoint) -> Double {
        let points = line.map { $0.yards(from: point) }
        return zip(points, points.dropFirst()).map { a, b in
            let dx = b.x - a.x, dy = b.y - a.y
            let length = dx * dx + dy * dy
            let t = length > 0 ? min(1, max(0, -(a.x * dx + a.y * dy) / length)) : 0
            return hypot(a.x + t * dx, a.y + t * dy)
        }.min() ?? .infinity
    }

    /// Yards to reach and to carry a bunker, measured toward its middle. Uses its
    /// full depth, so the back number clears all of it. Nil front = standing in it.
    static func bunkerYards(_ outline: [GeoPoint], from point: GeoPoint) -> (front: Double?, back: Double) {
        let c = centroid(of: outline).yards(from: point)
        let distance = max(hypot(c.x, c.y), 0.01)
        let depths = outline.map { p -> Double in
            let d = p.yards(from: point)
            return (d.x * c.x + d.y * c.y) / distance
        }
        let front = depths.min() ?? distance
        return (front > 0 ? front : nil, depths.max() ?? distance)
    }

    /// Still in play: ahead of the player, or beside the green.
    func isAhead(_ spot: GeoPoint, of point: GeoPoint) -> Bool {
        let g = center.yards(from: point), s = spot.yards(from: point)
        return g.x * s.x + g.y * s.y > 0 || spot.distance(to: center) < 40
    }

    /// Whether a spot lies left of the playing line, looking from tee to green.
    func isLeft(_ spot: GeoPoint) -> Bool {
        let points = line.map { $0.yards(from: spot) }
        var best = (distance: Double.infinity, left: false)
        for (a, b) in zip(points, points.dropFirst()) {
            let dx = b.x - a.x, dy = b.y - a.y, length = max(dx * dx + dy * dy, 0.01)
            let t = min(1, max(0, -(a.x * dx + a.y * dy) / length))
            let distance = hypot(a.x + t * dx, a.y + t * dy)
            if distance < best.distance { best = (distance, dy * a.x - dx * a.y > 0) }
        }
        return best.left
    }

    /// Front and back are where the straight line from the player through the
    /// green's center enters and leaves the green. On the green there is no front.
    func yardages(from point: GeoPoint) -> GreenYardages {
        let middle = center
        let c = middle.yards(from: point)
        let distance = hypot(c.x, c.y)
        guard distance > 0.5 else { return GreenYardages(front: nil, center: distance, back: nil) }
        let ux = c.x / distance, uy = c.y / distance
        let outline = green.map { $0.yards(from: point) }
        var ahead: [Double] = [], onGreen = false
        for (a, b) in zip(outline, outline.dropFirst()) {
            // Signed distance of each end from the sight line.
            let sa = ux * a.y - uy * a.x, sb = ux * b.y - uy * b.x
            if (sa > 0) != (sb > 0) {
                let t = sa / (sa - sb)
                let along = (a.x + t * (b.x - a.x)) * ux + (a.y + t * (b.y - a.y)) * uy
                if along > 0 { ahead.append(along); onGreen.toggle() }
            }
        }
        // An odd number of crossings ahead means the player is inside the outline.
        return GreenYardages(front: onGreen ? nil : ahead.min(), center: distance, back: ahead.max())
    }
}

struct GreenYardages {
    let front: Double?
    let center: Double
    let back: Double?
}

/// Latitude/longitude, stored in JSON as [lat, lon].
struct GeoPoint: Decodable, Equatable {
    let lat: Double
    let lon: Double

    init(lat: Double, lon: Double) { self.lat = lat; self.lon = lon }
    init(from decoder: Decoder) throws {
        var values = try decoder.unkeyedContainer()
        lat = try values.decode(Double.self)
        lon = try values.decode(Double.self)
    }

    /// Yards per degree at a latitude (WGS-84 series), exact enough over a golf course.
    private static func scale(at lat: Double) -> (x: Double, y: Double) {
        let r = lat * .pi / 180, yard = 0.9144
        return ((111_412.84 * cos(r) - 93.5 * cos(3 * r)) / yard,
                (111_132.92 - 559.82 * cos(2 * r) + 1.175 * cos(4 * r)) / yard)
    }

    /// East (x) and north (y) yards from an origin.
    func yards(from origin: GeoPoint) -> (x: Double, y: Double) {
        let s = Self.scale(at: (lat + origin.lat) / 2)
        return ((lon - origin.lon) * s.x, (lat - origin.lat) * s.y)
    }
    func offset(x: Double, y: Double) -> GeoPoint {
        let s = Self.scale(at: lat)
        return GeoPoint(lat: lat + y / s.y, lon: lon + x / s.x)
    }
    func distance(to other: GeoPoint) -> Double {
        let d = other.yards(from: self)
        return hypot(d.x, d.y)
    }
    /// Compass bearing in degrees, 0 = north.
    func bearing(to other: GeoPoint) -> Double {
        let d = other.yards(from: self)
        return (atan2(d.x, d.y) * 180 / .pi + 360).truncatingRemainder(dividingBy: 360)
    }
}

/// Places distance labels next to their spots without covering each other.
enum MapLabels {
    enum Place { case centered, left, right }

    /// One frame per label, in order; nil when its spot is off the map or there's no room.
    static func layout(_ labels: [(at: CGPoint, characters: Int, place: Place)], in size: CGSize,
                       avoiding: [CGRect] = []) -> [CGRect?] {
        let bounds = CGRect(origin: .zero, size: size)
        var taken = avoiding.filter { !$0.isNull }
        return labels.map { label in
            guard bounds.contains(label.at) else { return nil }
            if label.place == .centered {
                let w = CGFloat(label.characters) * 11 + 12
                let frame = CGRect(x: label.at.x - w / 2, y: label.at.y - 12, width: w, height: 24)
                taken.append(frame)
                return frame
            }
            let w = CGFloat(label.characters) * 7.5 + 8, h: CGFloat = 18
            let sides: [CGFloat] = label.place == .left ? [-1, 1] : [1, -1]
            for step in 0..<8 {
                for dy in step == 0 ? [0] : [CGFloat(step), -CGFloat(step)] {
                    for side in sides {
                        let x = side < 0 ? label.at.x - 10 - w : label.at.x + 10
                        let frame = CGRect(x: x, y: label.at.y - h / 2 + dy * 10, width: w, height: h)
                        if bounds.contains(frame), !taken.contains(where: { $0.insetBy(dx: -1, dy: -1).intersects(frame) }) {
                            taken.append(frame)
                            return frame
                        }
                    }
                }
            }
            return nil
        }
    }
}
