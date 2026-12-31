import CoreLocation
import Observation

/// Live position for the Course GPS screen. Runs only while that screen is open
/// and in the foreground; the position never leaves the phone and is never stored.
@MainActor @Observable
final class CourseLocation: NSObject, @preconcurrency CLLocationManagerDelegate {
    private(set) var location: CLLocation?
    private(set) var status: CLAuthorizationStatus
    private(set) var isApproximate: Bool
    @ObservationIgnored private let manager = CLLocationManager()
    @ObservationIgnored private var running = false

    override init() {
        status = manager.authorizationStatus
        isApproximate = manager.accuracyAuthorization == .reducedAccuracy
        super.init()
        manager.delegate = self
        manager.desiredAccuracy = kCLLocationAccuracyBest
        manager.distanceFilter = 1
        manager.activityType = .fitness
    }

    func start() {
        running = true
        if manager.authorizationStatus == .notDetermined { manager.requestWhenInUseAuthorization() }
        else { update() }
    }

    func stop() {
        running = false
        manager.stopUpdatingLocation()
    }

    private func update() {
        status = manager.authorizationStatus
        isApproximate = manager.accuracyAuthorization == .reducedAccuracy
        let allowed = status == .authorizedWhenInUse || status == .authorizedAlways
        if running && allowed { manager.startUpdatingLocation() } else { manager.stopUpdatingLocation() }
        if !allowed { location = nil }
    }

    func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) { update() }
    func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        // Skip cached fixes from before the screen opened, and invalid ones.
        guard let latest = locations.last, latest.horizontalAccuracy >= 0,
              abs(latest.timestamp.timeIntervalSinceNow) < 15 else { return }
        location = latest
    }
    func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        // Temporary failures (no fix yet) recover on their own; keep waiting.
    }
}
