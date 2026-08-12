import Foundation
import HealthKit
import Combine

@MainActor
protocol HealthStoreWriting: AnyObject {
    var isHealthDataAvailable: Bool { get }
    func requestAuthorization() async throws
    func authorizationStatus(for type: HKObjectType) -> HKAuthorizationStatus
    func save(_ samples: [HKSample]) async throws
    func saveWorkout(_ workout: WorkoutSummary) async throws
}

@MainActor
private final class LiveHealthStoreWriter: HealthStoreWriting {
    private let store = HKHealthStore()
    private let caloriesType = HKQuantityType(.activeEnergyBurned)

    var isHealthDataAvailable: Bool { HKHealthStore.isHealthDataAvailable() }

    func requestAuthorization() async throws {
        let types: Set<HKSampleType> = [
            HKQuantityType(.stepCount), HKQuantityType(.heartRate), caloriesType,
            HKQuantityType(.oxygenSaturation), HKCategoryType(.sleepAnalysis),
            HKWorkoutType.workoutType(), HKQuantityType(.distanceWalkingRunning),
            HKQuantityType(.distanceCycling),
        ]
        try await store.requestAuthorization(toShare: types, read: [])
    }

    func authorizationStatus(for type: HKObjectType) -> HKAuthorizationStatus {
        store.authorizationStatus(for: type)
    }

    func save(_ samples: [HKSample]) async throws {
        try await store.save(samples)
    }

    func saveWorkout(_ workout: WorkoutSummary) async throws {
        let start = Date(timeIntervalSince1970: TimeInterval(workout.startTimestamp))
        let end = Date(timeIntervalSince1970: TimeInterval(workout.endTimestamp))
        let config = HKWorkoutConfiguration()
        config.activityType = Self.activityType(for: workout.kind)
        let builder = HKWorkoutBuilder(healthStore: store, configuration: config, device: nil)
        try await builder.beginCollection(at: start)
        try await builder.addMetadata(Self.metadata(
            workout: workout, timestamp: workout.startTimestamp, kind: "workout"))

        var samples: [HKSample] = []
        if let distance = workout.distanceMeters, distance > 0 {
            let distanceType = config.activityType == .cycling
                ? HKQuantityType(.distanceCycling)
                : HKQuantityType(.distanceWalkingRunning)
            if authorizationStatus(for: distanceType) == .sharingAuthorized {
                samples.append(HKQuantitySample(
                    type: distanceType,
                    quantity: HKQuantity(unit: .meter(), doubleValue: Double(distance)),
                    start: start, end: end,
                    metadata: Self.metadata(workout: workout,
                                            timestamp: workout.startTimestamp, kind: "wdist")))
            }
        }
        if authorizationStatus(for: caloriesType) == .sharingAuthorized,
           let calories = workout.calories, calories > 0 {
            samples.append(HKQuantitySample(
                type: caloriesType,
                quantity: HKQuantity(unit: .kilocalorie(), doubleValue: Double(calories)),
                start: start, end: end,
                metadata: Self.metadata(workout: workout,
                                        timestamp: workout.startTimestamp, kind: "wkcal")))
        }
        if !samples.isEmpty { try await builder.addSamples(samples) }
        try await builder.endCollection(at: end)
        try await builder.finishWorkout()
    }

    private static func metadata(workout: WorkoutSummary, timestamp: Int,
                                 kind: String) -> [String: Any] {
        [HKMetadataKeySyncIdentifier:
            "hybridge.\(workout.watchID?.uuidString ?? "legacy").\(kind).\(timestamp)",
         HKMetadataKeySyncVersion: 1]
    }

    private static func activityType(for kind: String) -> HKWorkoutActivityType {
        switch kind {
        case "Running", "Treadmill": return .running
        case "Cycling", "Spinning": return .cycling
        case "Cross trainer": return .crossTraining
        case "Weightlifting": return .traditionalStrengthTraining
        case "Walking": return .walking
        case "Rowing machine": return .rowing
        case "Hiking": return .hiking
        default: return .other
        }
    }
}

/// Which types may be written, read once per export on the main actor.
///
/// File scope rather than nested in `HealthKitExporter` so it carries no global
/// actor isolation: the builders below construct these off the main actor.
private struct AuthFlags: Sendable {
    var steps = false
    var calories = false
    var heartRate = false
    var spo2 = false
    var sleep = false
    var workouts = false
}

/// Freshly-built HealthKit objects plus the timestamps they cover, handed from
/// the builder task back to the main actor. `HKSample` is not `Sendable`, but
/// every object here is constructed inside one builder call and never touched
/// again by it once returned.
private struct BuiltBatch: @unchecked Sendable {
    var samples: [HKSample] = []
    var covered: [String: [Int]] = [:]
}

/// Writes synced watch samples into Apple Health. Only samples newer than the
/// last export are written, so repeated exports don't duplicate.
@MainActor
final class HealthKitExporter: ObservableObject {
    static let shared = HealthKitExporter()

    @Published var lastExportDate: Date? {
        didSet { defaults.set(lastExportDate, forKey: Self.lastExportKey) }
    }
    @Published var isAvailable: Bool

    private let store: any HealthStoreWriting
    private let defaults: UserDefaults
    private static let lastExportKey = "healthLastExport"
    private static let exportedRangesKey = "healthExportedRanges"

    /// Per-watch timestamp intervals already exported, merged and sorted.
    ///
    /// This replaces the old "sample timestamp > lastExportDate" filter, which
    /// compared *sample* time against *wall-clock* export time and so skipped
    /// backfill forever: a second watch worn yesterday and synced today, or any
    /// watch that went a week without syncing, produced samples older than the
    /// last export that could never be written. An interval set records what
    /// was actually covered, so late-arriving older data still goes out.
    ///
    /// Keyed by watch UUID string ("legacy" for untagged pre-multi-watch rows).
    private var exportedRanges: [String: [ExportedRange]] = [:]

    struct ExportedRange: Codable {
        var start: Int
        var end: Int
        func covers(_ timestamp: Int) -> Bool { timestamp >= start && timestamp <= end }
    }

    private let stepsType = HKQuantityType(.stepCount)
    private let heartRateType = HKQuantityType(.heartRate)
    private let caloriesType = HKQuantityType(.activeEnergyBurned)
    private let spo2Type = HKQuantityType(.oxygenSaturation)
    private let sleepType = HKCategoryType(.sleepAnalysis)
    /// Coalesces foreground and background triggers into one transaction. The
    /// actor isolation protects `exportedRanges`; this task prevents actor
    /// reentrancy at HealthKit `await` points from starting a second export.
    private var activeExport: Task<Int, Error>?

    private static let autoExportKey = "healthAutoExportEnabled"
    private var autoExportCancellable: AnyCancellable?

    /// Watches `fitness`'s published arrays so newly-synced samples reach
    /// Apple Health while the app is foregrounded, without waiting for the
    /// next scheduled `BackgroundRefresher` run (which covers the app-suspended
    /// case on its own timer via `exportToHealthIfEnabled`). No-op unless the
    /// "auto-export" setting is on and HealthKit is already authorized —
    /// mirrors `BackgroundRefresher`'s no-prompt gate so a background-launched
    /// foreground session never surprises the user with a permission sheet.
    func startAutoExportObserving(_ fitness: FitnessStore) {
        guard autoExportCancellable == nil else { return }
        let publishers: [AnyPublisher<Void, Never>] = [
            fitness.$samples.map { _ in () }.eraseToAnyPublisher(),
            fitness.$spo2Samples.map { _ in () }.eraseToAnyPublisher(),
            fitness.$workouts.map { _ in () }.eraseToAnyPublisher(),
        ]
        autoExportCancellable = Publishers.MergeMany(publishers)
            // Coalesces one sync's several array updates into one export.
            .debounce(for: .seconds(3), scheduler: DispatchQueue.main)
            .sink { [weak self, weak fitness] in
                guard let fitness else { return }
                Task { await self?.autoExportIfEnabled(from: fitness) }
            }
    }

    private func autoExportIfEnabled(from fitness: FitnessStore) async {
        guard UserDefaults.standard.bool(forKey: Self.autoExportKey) else { return }
        guard isAvailable, canExportWithoutPrompt else { return }
        _ = try? await exportNewSamples(from: fitness, requestingAuthorization: false)
    }

    init(store: (any HealthStoreWriting)? = nil, defaults: UserDefaults = .standard) {
        let store = store ?? LiveHealthStoreWriter()
        self.store = store
        self.defaults = defaults
        self.isAvailable = store.isHealthDataAvailable
        lastExportDate = defaults.object(forKey: Self.lastExportKey) as? Date
        if let data = defaults.data(forKey: Self.exportedRangesKey),
           let decoded = try? JSONDecoder().decode([String: [ExportedRange]].self, from: data) {
            // Normalized on load so `alreadyExported` can binary-search: it
            // relies on the sorted-and-disjoint invariant `merged` establishes.
            exportedRanges = decoded.mapValues { Self.merged($0) }
        } else if let lastExport = lastExportDate {
            // Migration: existing installs have already written everything up
            // to `lastExportDate`. Seed one open-ended-at-the-start interval so
            // they don't get a mass re-export of months of history on upgrade.
            exportedRanges = ["*": [ExportedRange(start: .min, end: Int(lastExport.timeIntervalSince1970))]]
        }
    }

    /// Whether `timestamp` from `watchID` has already been exported. The "*"
    /// bucket is the pre-upgrade migration seed and applies to every watch.
    private func alreadyExported(_ timestamp: Int, watchID: UUID?) -> Bool {
        let key = watchID?.uuidString ?? "legacy"
        return Self.rangesCover(exportedRanges["*"] ?? [], timestamp)
            || Self.rangesCover(exportedRanges[key] ?? [], timestamp)
    }

    /// Binary search over sorted, disjoint ranges (the invariant `merged`
    /// establishes and `init` re-applies to decoded state).
    ///
    /// This was a linear scan, and the export asks it once per *stored* sample
    /// — so it cost O(samples × ranges). Coverage fragments once per gap in the
    /// data, which on real archives means thousands of ranges against hundreds
    /// of thousands of samples: the export froze the main actor for minutes.
    nonisolated static func rangesCover(_ ranges: [ExportedRange], _ timestamp: Int) -> Bool {
        var low = 0
        var high = ranges.count - 1
        while low <= high {
            let mid = low + (high - low) / 2
            if ranges[mid].end < timestamp {
                low = mid + 1
            } else if ranges[mid].start > timestamp {
                high = mid - 1
            } else {
                return true
            }
        }
        return false
    }

    /// Records `[start, end]` as exported for one watch, merging overlapping
    /// and adjacent intervals so the list stays a handful of entries.
    private func markExported(from start: Int, to end: Int, watchID: UUID?) {
        guard start <= end else { return }
        let key = watchID?.uuidString ?? "legacy"
        exportedRanges[key] = Self.merged((exportedRanges[key] ?? [])
                                          + [ExportedRange(start: start, end: end)])
        persistExportedRanges()
    }

    /// Activity samples are one per minute; a gap larger than this between two
    /// exported timestamps is treated as genuinely-missing data (a break in
    /// coverage), not just cadence. 90 s tolerates minor jitter while still
    /// breaking on a single skipped minute.
    nonisolated static let exportCadenceTolerance = 90

    /// Records the exact set of exported `timestamps` for one watch. Consecutive
    /// timestamps within the sampling cadence coalesce into a range, but a real
    /// gap starts a new one — so a minute missing at export time and arriving
    /// later still falls outside coverage and gets exported (§5.5). Contrast
    /// with `markExported(from:to:)`, whose single span swallows such gaps.
    private func markExported(timestamps: [Int], watchID: UUID?) {
        guard !timestamps.isEmpty else { return }
        let key = watchID?.uuidString ?? "legacy"
        let fresh = Self.contiguousRanges(timestamps, maxGap: Self.exportCadenceTolerance)
        exportedRanges[key] = Self.merged((exportedRanges[key] ?? []) + fresh)
        persistExportedRanges()
    }

    /// Builds `[start, end]` ranges from a set of timestamps, starting a new
    /// range wherever the gap to the next exceeds `maxGap`. Internal so it can
    /// be tested directly.
    nonisolated static func contiguousRanges(_ timestamps: [Int], maxGap: Int) -> [ExportedRange] {
        var ranges: [ExportedRange] = []
        for ts in timestamps.sorted() {
            if var last = ranges.last, ts - last.end <= maxGap {
                last.end = max(last.end, ts)
                ranges[ranges.count - 1] = last
            } else {
                ranges.append(ExportedRange(start: ts, end: ts))
            }
        }
        return ranges
    }

    /// Sorts and coalesces overlapping *and* adjacent intervals, so a run of
    /// contiguous daily syncs collapses to one entry instead of growing the
    /// list forever. Genuine gaps (a watch synced late, backfilling an earlier
    /// day) are preserved — that gap is what makes backfill exportable.
    /// Internal rather than private so it can be tested directly.
    nonisolated static func merged(_ ranges: [ExportedRange]) -> [ExportedRange] {
        var result: [ExportedRange] = []
        for range in ranges.sorted(by: { $0.start < $1.start }) {
            if var last = result.last, range.start <= last.end + 1 {
                last.end = max(last.end, range.end)
                result[result.count - 1] = last
            } else {
                result.append(range)
            }
        }
        return result
    }

    private func persistExportedRanges() {
        guard let data = try? JSONEncoder().encode(exportedRanges) else { return }
        defaults.set(data, forKey: Self.exportedRangesKey)
    }

    /// Stable identity for a written sample. HealthKit replaces rather than
    /// duplicates same-identifier samples from the same source, so even if the
    /// interval bookkeeping above is wrong (a restore, a reinstall), the user's
    /// Health store cannot end up with two copies of one minute.
    nonisolated private static func syncMetadata(watchID: UUID?, timestamp: Int, kind: String) -> [String: Any] {
        [HKMetadataKeySyncIdentifier: "hybridge.\(watchID?.uuidString ?? "legacy").\(kind).\(timestamp)",
         HKMetadataKeySyncVersion: 1]
    }

    func requestAuthorization() async throws {
        try await store.requestAuthorization()
    }

    /// Whether `fitness` holds any data point not yet covered by
    /// `exportedRanges` — lets the UI disable the export button instead of
    /// running an export just to discover there's nothing to do.
    func hasNewData(in fitness: FitnessStore) -> Bool {
        guard let latest = fitness.latestDataTimestamp else { return false }
        guard let lastExportDate else { return true }
        return latest > lastExportDate
    }

    /// Whether at least one type is already authorized, so a background
    /// run without HealthKit presenting its permission sheet — the gate for
    /// exporting from a background task, where prompting is forbidden.
    var canExportWithoutPrompt: Bool {
        [stepsType, heartRateType, caloriesType, spo2Type, sleepType, HKWorkoutType.workoutType(),
         HKQuantityType(.distanceWalkingRunning), HKQuantityType(.distanceCycling)]
            .contains { store.authorizationStatus(for: $0) == .sharingAuthorized }
    }

    /// Export everything newer than the last export. Returns sample count.
    /// `requestingAuthorization` is false for background-triggered exports,
    /// where presenting the permission sheet is forbidden — callers there
    /// must gate on `canExportWithoutPrompt` first.
    @discardableResult
    func exportNewSamples(from fitness: FitnessStore, requestingAuthorization: Bool = true) async throws -> Int {
        if let activeExport { return try await activeExport.value }
        let task = Task {
            try await self.performExport(from: fitness,
                                         requestingAuthorization: requestingAuthorization)
        }
        activeExport = task
        defer { activeExport = nil }
        return try await task.value
    }

    private func performExport(from fitness: FitnessStore,
                               requestingAuthorization: Bool) async throws -> Int {
        if requestingAuthorization {
            try await requestAuthorization()
        }

        // Read once rather than per sample. `authorizationStatus` is an ObjC
        // round trip into HKHealthStore, and the activity loop below asked it
        // three times for every stored sample — hundreds of thousands of calls
        // on a large archive, all of them on the main actor.
        let auth = AuthFlags(
            steps: authorized(stepsType), calories: authorized(caloriesType),
            heartRate: authorized(heartRateType), spo2: authorized(spo2Type),
            sleep: authorized(sleepType), workouts: authorized(HKWorkoutType.workoutType()))

        // Snapshot on the main actor. `FitnessStore` publishes these arrays and
        // mutates them there (merge runs inside MainActor.run), so iterating
        // them from a background task would race the copy-on-write buffer.
        var sleepSessions: [FitnessStore.SleepSession] = []
        if auth.sleep {
            for daysBack in 0..<14 {
                guard let day = Calendar.current.date(byAdding: .day, value: -daysBack, to: Date())
                else { continue }
                sleepSessions.append(contentsOf: fitness.sleepSessions(nightEnding: day))
            }
        }
        let snapshot = StoreSnapshot(samples: fitness.samples,
                                     spo2: fitness.spo2Samples,
                                     workouts: fitness.workouts,
                                     sleepSessions: sleepSessions)

        var savedSampleCount = 0
        // The exact timestamps exported, per watch, recorded once the write
        // succeeds. NOT a min/max span: a span marks everything between the
        // oldest and newest exported sample as covered, so a minute that was
        // missing at export time (a second watch's data not yet synced) and
        // arrives later would be seen as already-exported and dropped forever
        // (§5.5). Collecting the actual timestamps preserves the gaps.
        var covered: [String: [Int]] = [:]
        func note(_ built: BuiltBatch) {
            for (key, timestamps) in built.covered {
                covered[key, default: []].append(contentsOf: timestamps)
            }
        }
        // Saving a batch is the only main-actor work left in the loop: the
        // HealthKit objects themselves are constructed off it (`build`).
        func save(_ built: BuiltBatch) async throws {
            guard !built.samples.isEmpty else { return note(built) }
            try await store.save(built.samples)
            savedSampleCount += built.samples.count
            note(built)
        }

        // Filtering stays here (a binary search per sample); only the selected
        // samples cross over to be turned into HealthKit objects, a chunk at a
        // time, so a multi-month first export never materializes in one piece.
        var pending: [ActivitySample] = []
        pending.reserveCapacity(Self.activityChunkSize)
        for sample in snapshot.samples
        where !alreadyExported(sample.timestamp, watchID: sample.watchID) {
            pending.append(sample)
            if pending.count >= Self.activityChunkSize {
                let chunk = pending
                pending.removeAll(keepingCapacity: true)
                let built = await Self.build(activity: chunk, auth: auth)
                try await save(built)
            }
        }
        if !pending.isEmpty {
            let built = await Self.build(activity: pending, auth: auth)
            try await save(built)
        }

        if auth.spo2 {
            var pendingSpO2: [SpO2Sample] = []
            pendingSpO2.reserveCapacity(Self.chunkSize)
            for sample in snapshot.spo2
            where !alreadyExported(sample.timestamp, watchID: sample.watchID) {
                pendingSpO2.append(sample)
                if pendingSpO2.count >= Self.chunkSize {
                    let chunk = pendingSpO2
                    pendingSpO2.removeAll(keepingCapacity: true)
                    let built = await Self.build(spo2: chunk)
                    try await save(built)
                }
            }
            if !pendingSpO2.isEmpty {
                let built = await Self.build(spo2: pendingSpO2)
                try await save(built)
            }
        }

        // Inferred sleep sessions for the last 14 nights. These are derived
        // rather than recorded, so they carry no watch id; key them on the
        // session end and let the sync identifier dedup re-derived sessions
        // (a session can grow as later samples arrive). At most a handful per
        // run, so they are built inline.
        var sleepCovered: [Int] = []
        var sleepBatch: [HKSample] = []
        for session in snapshot.sleepSessions
        where auth.sleep && !alreadyExported(session.endTimestamp, watchID: nil) {
            sleepBatch.append(HKCategorySample(
                type: sleepType,
                value: HKCategoryValueSleepAnalysis.asleepUnspecified.rawValue,
                start: Date(timeIntervalSince1970: TimeInterval(session.startTimestamp)),
                end: Date(timeIntervalSince1970: TimeInterval(session.endTimestamp)),
                metadata: Self.syncMetadata(watchID: nil,
                                            timestamp: session.startTimestamp, kind: "sleep")))
            sleepCovered.append(session.endTimestamp)
        }
        if !sleepBatch.isEmpty {
            try await store.save(sleepBatch)
            savedSampleCount += sleepBatch.count
        }

        let workouts = auth.workouts ? snapshot.workouts.filter {
            !alreadyExported($0.endTimestamp, watchID: $0.watchID)
                && $0.endTimestamp > $0.startTimestamp
        } : []
        for workout in workouts {
            try await store.saveWorkout(workout)
            // Checkpoint each successful workout immediately. If a later
            // builder fails, this one remains repeat-safe on the next run.
            markExported(timestamps: [workout.endTimestamp], watchID: workout.watchID)
        }
        // Only after the writes land — a throw above leaves the ranges
        // untouched so the next run retries instead of skipping.
        for (key, timestamps) in covered {
            markExported(timestamps: timestamps,
                         watchID: key == "legacy" ? nil : UUID(uuidString: key))
        }
        if !sleepCovered.isEmpty {
            markExported(timestamps: sleepCovered, watchID: nil)
        }
        lastExportDate = Date()
        return savedSampleCount + workouts.count
    }

    private func authorized(_ type: HKSampleType) -> Bool {
        store.authorizationStatus(for: type) == .sharingAuthorized
    }

    /// How many source samples are converted (and then saved) at a time. The
    /// activity chunk is smaller because one sample yields up to three objects.
    private static let chunkSize = 5000
    private static let activityChunkSize = 2000

    /// Builds the HealthKit objects for one chunk **off the main actor**.
    ///
    /// Constructing `HKQuantitySample`s is the bulk of an export's CPU time, and
    /// this type is `@MainActor`, so it all ran on the main thread between the
    /// (few) save suspension points — the UI froze for the whole export.
    private nonisolated static func build(activity samples: [ActivitySample],
                                          auth: AuthFlags) async -> BuiltBatch {
        await Task.detached(priority: .utility) {
            var built = BuiltBatch()
            built.samples.reserveCapacity(samples.count)
            for sample in samples {
                let initialCount = built.samples.count
                let start = Date(timeIntervalSince1970: TimeInterval(sample.timestamp))
                let end = start.addingTimeInterval(60)
                if auth.steps, sample.stepCount > 0 {
                    built.samples.append(HKQuantitySample(
                        type: HKQuantityType(.stepCount),
                        quantity: HKQuantity(unit: .count(), doubleValue: Double(sample.stepCount)),
                        start: start, end: end,
                        metadata: Self.syncMetadata(watchID: sample.watchID,
                                                    timestamp: sample.timestamp, kind: "steps")))
                }
                // The watch's per-minute calorie figure is a total-energy estimate
                // (it accrues even at rest), so writing every sample into
                // activeEnergyBurned inflates Apple's Move ring — completing it while
                // idle. Only samples the watch flagged active count as active energy.
                if auth.calories, sample.isActive && sample.calories > 0 {
                    built.samples.append(HKQuantitySample(
                        type: HKQuantityType(.activeEnergyBurned),
                        quantity: HKQuantity(unit: .kilocalorie(), doubleValue: Double(sample.calories)),
                        start: start, end: end,
                        metadata: Self.syncMetadata(watchID: sample.watchID,
                                                    timestamp: sample.timestamp, kind: "kcal")))
                }
                if auth.heartRate, sample.hasValidHeartRate {
                    built.samples.append(HKQuantitySample(
                        type: HKQuantityType(.heartRate),
                        quantity: HKQuantity(unit: HKUnit.count().unitDivided(by: .minute()),
                                             doubleValue: Double(sample.heartRate)),
                        start: start, end: start,
                        metadata: Self.syncMetadata(watchID: sample.watchID,
                                                    timestamp: sample.timestamp, kind: "hr")))
                }
                // A minute is covered once it has been dealt with: either it
                // produced samples, or it holds nothing this exporter would ever
                // write. Marking the empty ones matters — leaving them out
                // punched a hole in coverage every idle minute (an overnight
                // hour with three heart-rate readings became three separate
                // ranges), and that fragmentation is what made the coverage
                // lookup and its stored JSON grow without bound. A minute
                // skipped only because its type is unauthorized is *not* noted,
                // so it still exports if permission is granted later.
                if built.samples.count > initialCount || !Self.hasExportableContent(sample) {
                    built.covered[sample.watchID?.uuidString ?? "legacy", default: []]
                        .append(sample.timestamp)
                }
            }
            return built
        }.value
    }

    /// Whether a sample holds anything the exporter writes, ignoring
    /// authorization — the "was there ever anything here?" half of coverage.
    private nonisolated static func hasExportableContent(_ sample: ActivitySample) -> Bool {
        sample.stepCount > 0 || (sample.isActive && sample.calories > 0) || sample.hasValidHeartRate
    }

    private nonisolated static func build(spo2 samples: [SpO2Sample]) async -> BuiltBatch {
        await Task.detached(priority: .utility) {
            var built = BuiltBatch()
            built.samples.reserveCapacity(samples.count)
            for sample in samples {
                let key = sample.watchID?.uuidString ?? "legacy"
                guard sample.value > 0, sample.value <= 100 else {
                    // Out-of-range readings are unwritable, not pending.
                    built.covered[key, default: []].append(sample.timestamp)
                    continue
                }
                let date = Date(timeIntervalSince1970: TimeInterval(sample.timestamp))
                built.samples.append(HKQuantitySample(
                    type: HKQuantityType(.oxygenSaturation),
                    quantity: HKQuantity(unit: .percent(), doubleValue: Double(sample.value) / 100.0),
                    start: date, end: date,
                    metadata: Self.syncMetadata(watchID: sample.watchID,
                                                timestamp: sample.timestamp, kind: "spo2")))
                built.covered[key, default: []].append(sample.timestamp)
            }
            return built
        }.value
    }

    /// Immutable copy of everything the export reads, taken on the main actor.
    private struct StoreSnapshot {
        var samples: [ActivitySample]
        var spo2: [SpO2Sample]
        var workouts: [WorkoutSummary]
        var sleepSessions: [FitnessStore.SleepSession]
    }

}
