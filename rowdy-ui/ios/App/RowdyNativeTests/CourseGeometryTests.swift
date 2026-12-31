import XCTest

final class CourseGeometryTests: XCTestCase {
    private func torrey() throws -> CourseMap {
        try XCTUnwrap(CourseMap.load(id: "torrey-pines-north", bundle: Bundle(for: Self.self)))
    }

    func testDistanceAndBearing() {
        // One arc-minute of latitude at 32.9° is 1848.6 m = 2021.7 yd.
        let a = GeoPoint(lat: 32.9, lon: -117.25), b = GeoPoint(lat: 32.9 + 1 / 60, lon: -117.25)
        XCTAssertEqual(a.distance(to: b), 2021.7, accuracy: 0.5)
        XCTAssertEqual(a.bearing(to: b), 0, accuracy: 0.01)
        XCTAssertEqual(a.bearing(to: a.offset(x: 100, y: 0)), 90, accuracy: 0.01)
        XCTAssertEqual(a.distance(to: a.offset(x: 30, y: 40)), 50, accuracy: 0.01)
    }

    func testSquareGreen() {
        let c = GeoPoint(lat: 32.9, lon: -117.25)
        let green = [(-10.0, -10.0), (10, -10), (10, 10), (-10, 10), (-10, -10)].map { c.offset(x: $0.0, y: $0.1) }
        let hole = CourseHole(number: 1, par: 4, line: [c.offset(x: 0, y: -400), c], green: green)
        let approach = hole.yardages(from: c.offset(x: 0, y: -150))
        XCTAssertEqual(try XCTUnwrap(approach.front), 140, accuracy: 0.1)
        XCTAssertEqual(approach.center, 150, accuracy: 0.1)
        XCTAssertEqual(try XCTUnwrap(approach.back), 160, accuracy: 0.1)
        let on = hole.yardages(from: c.offset(x: 0, y: -4))
        XCTAssertNil(on.front)
        XCTAssertEqual(on.center, 4, accuracy: 0.1)
        XCTAssertEqual(try XCTUnwrap(on.back), 14, accuracy: 0.1)
        XCTAssertEqual(hole.yardsFromLine(c.offset(x: 25, y: -200)), 25, accuracy: 0.1)
    }

    func testTorreyPinesNorthData() throws {
        let course = try torrey()
        XCTAssertEqual(course.holes.map(\.number), Array(1...18))
        XCTAssertEqual(course.holes.map(\.par), [4, 4, 3, 4, 5, 4, 4, 3, 5, 5, 4, 3, 4, 4, 3, 4, 5, 4])
        // Scorecard yardages (04/2020): back tee, except 14, which is mapped from the brown tee.
        let card: [Double] = [421, 495, 241, 479, 525, 416, 322, 214, 556, 536, 339, 203, 459, 408, 202, 393, 520, 486]
        for (hole, expected) in zip(course.holes, card) {
            XCTAssertEqual(hole.green.first, hole.green.last, "hole \(hole.number) green is closed")
            XCTAssertLessThan(try XCTUnwrap(hole.line.last).distance(to: hole.center), 5, "hole \(hole.number)")
            let length = zip(hole.line, hole.line.dropFirst()).reduce(0) { $0 + $1.0.distance(to: $1.1) }
            XCTAssertEqual(length, expected, accuracy: 10, "hole \(hole.number)")
            let yards = hole.yardages(from: hole.line[hole.line.count - 2])
            XCTAssertLessThan(try XCTUnwrap(yards.front), yards.center)
            XCTAssertGreaterThan(try XCTUnwrap(yards.back), yards.center)
        }
    }

    func testBunkersAndCarries() throws {
        let c = GeoPoint(lat: 32.9, lon: -117.25)
        let square = [(-5.0, 95.0), (5, 95), (5, 110), (-5, 110), (-5, 95)].map { c.offset(x: $0.0, y: $0.1) }
        let ahead = CourseHole.bunkerYards(square, from: c)
        XCTAssertEqual(try XCTUnwrap(ahead.front), 95, accuracy: 0.1)
        XCTAssertEqual(ahead.back, 110, accuracy: 0.1)
        XCTAssertNil(CourseHole.bunkerYards(square, from: c.offset(x: 0, y: 100)).front)

        let course = try torrey()
        for hole in course.holes {
            XCTAssertFalse(hole.bunkers.isEmpty, "hole \(hole.number)")
            for bunker in hole.bunkers { XCTAssertEqual(bunker.first, bunker.last) }
        }
        XCTAssertEqual(course.holes.filter { !$0.carries.isEmpty }.map(\.number), [12, 17])
        let twelve = course.holes[11]
        XCTAssertEqual(twelve.tee.distance(to: twelve.carries[0][0]), 45, accuracy: 2)
        XCTAssertEqual(twelve.tee.distance(to: twelve.carries[0][1]), 176, accuracy: 2)
        XCTAssertTrue(twelve.isAhead(twelve.carries[0][0], of: twelve.tee))
        XCTAssertFalse(twelve.isAhead(twelve.tee, of: twelve.carries[0][1]))
    }

    func testLeftOfLine() {
        let c = GeoPoint(lat: 32.9, lon: -117.25)
        let hole = CourseHole(number: 1, par: 4, line: [c, c.offset(x: 0, y: 400)], green: [c, c, c, c])
        XCTAssertTrue(hole.isLeft(c.offset(x: -20, y: 200)))
        XCTAssertFalse(hole.isLeft(c.offset(x: 20, y: 200)))
    }

    func testLabelsNeverOverlap() {
        var spots: [(at: CGPoint, size: CGSize, place: MapLabels.Place)] = []
        for i in 0..<8 {
            let place: MapLabels.Place = i % 2 == 0 ? .left : .right
            spots.append((at: CGPoint(x: Double(200 + i * 3), y: Double(60 + i * 4)), size: CGSize(width: 76, height: 34), place: place))
        }
        let green = CGRect(x: 190, y: 40, width: 30, height: 30)
        let frames = MapLabels.layout(spots, in: CGSize(width: 390, height: 600), avoiding: [green]).compactMap { $0 }
        XCTAssertEqual(frames.count, 8)
        for (i, a) in frames.enumerated() {
            XCTAssertFalse(a.intersects(green))
            for b in frames.dropFirst(i + 1) { XCTAssertFalse(a.intersects(b)) }
        }
        XCTAssertNil(MapLabels.layout([(at: CGPoint(x: -5, y: 5), size: CGSize(width: 76, height: 34), place: .left)], in: CGSize(width: 390, height: 600))[0])
    }

    func testNearestHoleAndUnknownCourse() throws {
        let course = try torrey()
        for (index, hole) in course.holes.enumerated() {
            XCTAssertEqual(course.nearestHole(to: hole.center).index, index)
        }
        XCTAssertGreaterThan(course.nearestHole(to: GeoPoint(lat: 32.7157, lon: -117.1611)).yards, 3520)
        XCTAssertNil(CourseMap.load(id: "../Info", bundle: Bundle(for: Self.self)))
    }
}
