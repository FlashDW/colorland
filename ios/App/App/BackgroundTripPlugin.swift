import Foundation
import Capacitor
import CoreLocation
import UIKit

/**
 * Keeps a walk being drawn going while Colorland is in the background: the phone locked, or another
 * app open. The game's page stops running there, so this records where the player goes, on the
 * phone, until the page is back and takes it (`take`). The page then sends it to the server, which
 * draws it as it was walked (client/src/backgroundTrip.ts).
 *
 * It records only between the page's `start` (the player tapped Start drawing) and `stop` (Stop
 * drawing), and only while the app is in the background: on screen, the page has the location
 * itself. iOS shows the app is using location (the blue indicator) all the while. It stops by itself,
 * keeping what it has, once the player hasn't moved for an hour, or after 10 hours.
 *
 * What it records is kept in a file until the page takes it, so a walk survives iOS closing the app.
 */
@objc(BackgroundTripPlugin)
public class BackgroundTripPlugin: CAPPlugin, CAPBridgedPlugin, CLLocationManagerDelegate {
    public let identifier = "BackgroundTripPlugin"
    public let jsName = "BackgroundTrip"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "start", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "take", returnType: CAPPluginReturnPromise)
    ]

    /// A fix is kept if it is at least this precise (metres; the server draws with ±40 m)...
    private static let worstAccuracy: CLLocationAccuracy = 100
    /// ...and this far (metres) and this long (seconds) from the last one kept, or this long after it
    /// (standing still: the server joins fixes up to 2 minutes apart).
    private static let minMove: CLLocationDistance = 8
    private static let minGap: TimeInterval = 3
    private static let keepAlive: TimeInterval = 30
    /// It stops by itself once every fix for this long has been within this of one spot (metres, plus
    /// the fix's own accuracy)...
    private static let stillFor: TimeInterval = 60 * 60
    private static let stillRadius: CLLocationDistance = 50
    /// ...after this long in the background, or with this many fixes waiting for the page.
    private static let longest: TimeInterval = 10 * 60 * 60
    private static let mostFixes = 15_000

    private enum Keys {
        static let trip = "colorland.backgroundTrip.trip"
        static let stopped = "colorland.backgroundTrip.stopped"
    }

    private let defaults = UserDefaults.standard
    private var manager: CLLocationManager?
    /// The trip being recorded (the page's id for it), 0 for none.
    private var trip: Double = 0
    private var recording = false
    /// Why recording stopped by itself ("still", "time", "full" or "denied"), if it did.
    private var stopped: String?
    /// Recorded, not taken yet: [latitude, longitude, accuracy in metres, time in ms since 1970].
    private var fixes: [[Double]] = []
    private var lastKept: CLLocation?
    /// Where the player has been within reach of since (for stopping once they stay put).
    private var stillSince: CLLocation?
    /// When the app last went into the background.
    private var backgroundSince: Date?
    private var file: URL?

    override public func load() {
        file = Self.fileURL()
        trip = defaults.double(forKey: Keys.trip)
        stopped = defaults.string(forKey: Keys.stopped)
        fixes = readFixes()
        NotificationCenter.default.addObserver(self, selector: #selector(didEnterBackground),
                                               name: UIApplication.didEnterBackgroundNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(willEnterForeground),
                                               name: UIApplication.willEnterForegroundNotification, object: nil)
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
    }

    /// Starts recording for trip `trip` (going on with it if it is the one already recorded).
    @objc func start(_ call: CAPPluginCall) {
        guard let id = call.getDouble("trip"), id > 0 else {
            call.reject("No trip given.")
            return
        }
        DispatchQueue.main.async {
            if id != self.trip {
                // A new trip: anything recorded for another one goes.
                self.clear()
                self.trip = id
                self.defaults.set(id, forKey: Keys.trip)
            }
            self.setStopped(nil)
            self.recording = true
            self.begin()
            call.resolve(["background": Self.backgroundModeOn])
        }
    }

    /// Stops recording, and forgets what was recorded.
    @objc func stop(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.end()
            self.clear()
            self.trip = 0
            self.defaults.removeObject(forKey: Keys.trip)
            self.setStopped(nil)
            call.resolve()
        }
    }

    /// What was recorded since the last time, handed over (and no longer kept here), with the trip
    /// it was for, whether recording is still going, and why it stopped if it stopped by itself.
    @objc func take(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            var result: [String: Any] = [
                "trip": self.trip,
                "recording": self.recording,
                "fixes": self.fixes.map { ["lat": $0[0], "lng": $0[1], "accuracy": $0[2], "t": $0[3]] }
            ]
            if let reason = self.stopped { result["stopped"] = reason }
            self.fixes = []
            self.removeFile()
            call.resolve(result)
        }
    }

    // MARK: - Recording

    /// The app has the background location mode (Info.plist): without it, iOS would stop the app
    /// for asking to record in the background.
    private static let backgroundModeOn: Bool = {
        let modes = Bundle.main.object(forInfoDictionaryKey: "UIBackgroundModes") as? [String] ?? []
        return modes.contains("location")
    }()

    private func begin() {
        let m = manager ?? CLLocationManager()
        if manager == nil {
            m.delegate = self
            m.activityType = .fitness
            m.desiredAccuracy = kCLLocationAccuracyBest
            m.distanceFilter = kCLDistanceFilterNone
            m.pausesLocationUpdatesAutomatically = false
            manager = m
        }
        if Self.backgroundModeOn {
            m.allowsBackgroundLocationUpdates = true
            m.showsBackgroundLocationIndicator = true
        }
        // (Started while the app is on screen, so with "While Using" permission it carries on in the
        // background.)
        m.startUpdatingLocation()
    }

    private func end() {
        recording = false
        if let m = manager {
            m.stopUpdatingLocation()
            if Self.backgroundModeOn { m.allowsBackgroundLocationUpdates = false }
        }
        lastKept = nil
        stillSince = nil
    }

    private func stopBySelf(_ reason: String) {
        end()
        setStopped(reason)
    }

    private func setStopped(_ reason: String?) {
        stopped = reason
        if let reason = reason {
            defaults.set(reason, forKey: Keys.stopped)
        } else {
            defaults.removeObject(forKey: Keys.stopped)
        }
    }

    @objc private func didEnterBackground() {
        backgroundSince = Date()
        lastKept = nil
        stillSince = nil
    }

    @objc private func willEnterForeground() {
        backgroundSince = nil
    }

    public func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        // On screen the page has the location itself.
        guard recording, UIApplication.shared.applicationState == .background else { return }
        if backgroundSince == nil { backgroundSince = Date() }
        for location in locations {
            keep(location)
            if !recording { break }
        }
    }

    public func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        if recording, (error as? CLError)?.code == .denied { stopBySelf("denied") }
    }

    public func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        let status = manager.authorizationStatus
        if recording, status == .denied || status == .restricted { stopBySelf("denied") }
    }

    private func keep(_ location: CLLocation) {
        let accuracy = location.horizontalAccuracy
        guard accuracy >= 0, accuracy <= Self.worstAccuracy, CLLocationCoordinate2DIsValid(location.coordinate),
              abs(location.timestamp.timeIntervalSinceNow) < 120 else { return }
        if let last = lastKept {
            let gap = location.timestamp.timeIntervalSince(last.timestamp)
            guard gap > 0 else { return }
            let moved = location.distance(from: last)
            guard (moved >= Self.minMove && gap >= Self.minGap) || gap >= Self.keepAlive else { return }
        }
        lastKept = location
        let fix = [location.coordinate.latitude, location.coordinate.longitude, accuracy,
                   (location.timestamp.timeIntervalSince1970 * 1000).rounded()]
        fixes.append(fix)
        append(fix)

        if let still = stillSince, location.distance(from: still) <= Self.stillRadius + accuracy {
            if location.timestamp.timeIntervalSince(still.timestamp) >= Self.stillFor {
                stopBySelf("still")
                return
            }
        } else {
            stillSince = location
        }
        if let since = backgroundSince, Date().timeIntervalSince(since) >= Self.longest {
            stopBySelf("time")
        } else if fixes.count >= Self.mostFixes {
            stopBySelf("full")
        }
    }

    // MARK: - The file

    /// 4 numbers a fix (see `fixes`), 8 bytes each.
    private static let fixSize = 4 * MemoryLayout<Double>.size

    private static func fileURL() -> URL? {
        guard let dir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first else { return nil }
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir.appendingPathComponent("background-trip.bin")
    }

    private func append(_ fix: [Double]) {
        guard let file = file else { return }
        let data = fix.withUnsafeBufferPointer { Data(buffer: $0) }
        if !FileManager.default.fileExists(atPath: file.path) {
            // (Written to with the phone locked: readable once it has been unlocked since it started.)
            FileManager.default.createFile(atPath: file.path, contents: nil,
                                           attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
        }
        guard let handle = try? FileHandle(forWritingTo: file) else { return }
        defer { try? handle.close() }
        do {
            try handle.seekToEnd()
            try handle.write(contentsOf: data)
        } catch {
            CAPLog.print("BackgroundTrip: couldn't save a fix: \(error)")
        }
    }

    private func readFixes() -> [[Double]] {
        guard let file = file, let data = try? Data(contentsOf: file) else { return [] }
        var out: [[Double]] = []
        data.withUnsafeBytes { bytes in
            var offset = 0
            // (A fix cut short by the app closing mid-write is left out.)
            while offset + Self.fixSize <= bytes.count {
                let fix = (0..<4).map { bytes.loadUnaligned(fromByteOffset: offset + $0 * 8, as: Double.self) }
                if fix.allSatisfy({ $0.isFinite }) { out.append(fix) }
                offset += Self.fixSize
            }
        }
        return out
    }

    private func removeFile() {
        guard let file = file else { return }
        try? FileManager.default.removeItem(at: file)
    }

    private func clear() {
        fixes = []
        removeFile()
    }
}
