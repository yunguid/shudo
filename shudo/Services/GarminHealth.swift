import Foundation
import HealthKit

/// Daily physiological recovery metrics synced from Garmin via omarchy-healthd
/// and stored in `public.garmin_daily_metrics`.
struct GarminDailyMetric: Codable, Equatable, Sendable {
    enum State: String, Codable, Equatable, Sendable {
        case normal
        case taxed
        case depleted
        case recovering
        case stale
    }

    let userId: String?
    let localDay: String
    let syncedAt: Date
    let source: String
    let wornOvernight: Bool?
    let sleepMinutes: Int?
    let sleepDeepMinutes: Int?
    let sleepRemMinutes: Int?
    let sleepLightMinutes: Int?
    let sleepAwakeMinutes: Int?
    let sleepScore: Int?
    let sleepMidpointMin: Int?
    let sleepMidpointDriftMin: Int?
    let sleepDebt3dMin: Int?
    let hrvOvernightMs: Double?
    let hrvBaseline30dMs: Double?
    let hrvMad30d: Double?
    let hrvLowStreakDays: Int?
    let rhrBpm: Int?
    let rhrDelta14dBpm: Double?
    let respMedianBrpm: Double?
    let respDelta14dBrpm: Double?
    let bodyBatteryPeak: Int?
    let bodyBatteryLow: Int?
    let stressMedian: Int?
    let spo2Median: Double?
    let latestHrBpm: Int?
    let latestHrAt: Date?
    let trainingLoadAcute7d: Double?
    let trainingLoadChronic28d: Double?
    let trainingAcwr: Double?
    let state: State
    let flags: [String]
    let summary: String
    let rawBlobCount: Int

    enum CodingKeys: String, CodingKey {
        case userId = "user_id"
        case localDay = "local_day"
        case syncedAt = "synced_at"
        case source
        case wornOvernight = "worn_overnight"
        case sleepMinutes = "sleep_minutes"
        case sleepDeepMinutes = "sleep_deep_minutes"
        case sleepRemMinutes = "sleep_rem_minutes"
        case sleepLightMinutes = "sleep_light_minutes"
        case sleepAwakeMinutes = "sleep_awake_minutes"
        case sleepScore = "sleep_score"
        case sleepMidpointMin = "sleep_midpoint_min"
        case sleepMidpointDriftMin = "sleep_midpoint_drift_min"
        case sleepDebt3dMin = "sleep_debt_3d_min"
        case hrvOvernightMs = "hrv_overnight_ms"
        case hrvBaseline30dMs = "hrv_baseline_30d_ms"
        case hrvMad30d = "hrv_mad_30d"
        case hrvLowStreakDays = "hrv_low_streak_days"
        case rhrBpm = "rhr_bpm"
        case rhrDelta14dBpm = "rhr_delta_14d_bpm"
        case respMedianBrpm = "resp_median_brpm"
        case respDelta14dBrpm = "resp_delta_14d_brpm"
        case bodyBatteryPeak = "body_battery_peak"
        case bodyBatteryLow = "body_battery_low"
        case stressMedian = "stress_median"
        case spo2Median = "spo2_median"
        case latestHrBpm = "latest_hr_bpm"
        case latestHrAt = "latest_hr_at"
        case trainingLoadAcute7d = "training_load_acute_7d"
        case trainingLoadChronic28d = "training_load_chronic_28d"
        case trainingAcwr = "training_acwr"
        case state
        case flags
        case summary
        case rawBlobCount = "raw_blob_count"
    }

    static func parseISODate(_ value: String) -> Date? {
        let fractional = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
        if let date = try? fractional.parse(value) { return date }
        let plain = Date.ISO8601FormatStyle(includingFractionalSeconds: false)
        return try? plain.parse(value)
    }

    static func makeDecoder() -> JSONDecoder {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .custom { decoder in
            let container = try decoder.singleValueContainer()
            let string = try container.decode(String.self)
            guard let date = parseISODate(string) else {
                throw DecodingError.dataCorruptedError(
                    in: container,
                    debugDescription: "Invalid ISO-8601 timestamp: \(string)"
                )
            }
            return date
        }
        return decoder
    }

    static func makeEncoder() -> JSONEncoder {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .custom { date, encoder in
            var container = encoder.singleValueContainer()
            try container.encode(date.formatted(.iso8601))
        }
        return encoder
    }

    static func decodeList(from data: Data) throws -> [GarminDailyMetric] {
        try makeDecoder().decode([GarminDailyMetric].self, from: data)
    }

    var isFlagged: Bool {
        state != .normal || !flags.isEmpty
    }

    var stateLabel: String? {
        switch state {
        case .normal:
            return flags.isEmpty ? nil : "Watch flag"
        case .taxed:
            return "Taxed"
        case .depleted:
            return "Depleted"
        case .recovering:
            return "Recovering"
        case .stale:
            return "Sync stale"
        }
    }

    var formattedFlags: [String] {
        flags
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "_", with: " ") }
            .filter { !$0.isEmpty }
    }

    var sleepText: String? {
        guard let sleepMinutes, sleepMinutes > 0 else { return nil }
        return "\(sleepMinutes / 60)h \(sleepMinutes % 60)m"
    }

    var hrvText: String? {
        guard let hrv = hrvOvernightMs else { return nil }
        let value = Int(hrv.rounded())
        guard let baseline = hrvBaseline30dMs else { return "\(value) ms" }
        let delta = Int((hrv - baseline).rounded())
        if delta == 0 { return "\(value) ms (on baseline)" }
        let sign = delta > 0 ? "+" : ""
        return "\(value) ms (\(sign)\(delta))"
    }

    var rhrText: String? {
        guard let rhr = rhrBpm else { return nil }
        if let delta = rhrDelta14dBpm {
            let rounded = Int(delta.rounded())
            if rounded != 0 {
                let sign = rounded > 0 ? "+" : ""
                return "\(rhr) bpm (\(sign)\(rounded))"
            }
        }
        return "\(rhr) bpm"
    }

    var bodyBatteryText: String? {
        switch (bodyBatteryPeak, bodyBatteryLow) {
        case (let peak?, let low?):
            return "\(peak) peak · \(low) low"
        case (let peak?, nil):
            return "\(peak) peak"
        case (nil, let low?):
            return "\(low) low"
        case (nil, nil):
            return nil
        }
    }

    func isStale(relativeTo now: Date = Date()) -> Bool {
        state == .stale || now.timeIntervalSince(syncedAt) > 6 * 3600
    }
}

extension SupabaseService {
    static let garminDailyMetricColumns =
        "user_id,local_day,synced_at,source,worn_overnight,sleep_minutes,sleep_deep_minutes,sleep_rem_minutes,sleep_light_minutes,sleep_awake_minutes,sleep_score,sleep_midpoint_min,sleep_midpoint_drift_min,sleep_debt_3d_min,hrv_overnight_ms,hrv_baseline_30d_ms,hrv_mad_30d,hrv_low_streak_days,rhr_bpm,rhr_delta_14d_bpm,resp_median_brpm,resp_delta_14d_brpm,body_battery_peak,body_battery_low,stress_median,spo2_median,latest_hr_bpm,latest_hr_at,training_load_acute_7d,training_load_chronic_28d,training_acwr,state,flags,summary,raw_blob_count"

    /// Fetches the latest synced daily Garmin recovery row for the signed-in
    /// user via RLS. Returns `nil` when no data exists or the endpoint is not
    /// yet deployed.
    func fetchLatestGarminDailyMetric(userId: String? = nil) async throws -> GarminDailyMetric? {
        let jwt = try await currentJWT()
        let resolvedUserId = try userId ?? currentUserId()
        var components = URLComponents(
            url: supabaseUrl.appendingPathComponent("/rest/v1/garmin_daily_metrics"),
            resolvingAgainstBaseURL: false
        )!
        components.queryItems = [
            URLQueryItem(name: "select", value: Self.garminDailyMetricColumns),
            URLQueryItem(name: "user_id", value: "eq.\(resolvedUserId)"),
            URLQueryItem(name: "order", value: "local_day.desc"),
            URLQueryItem(name: "limit", value: "1"),
        ]
        var request = URLRequest(url: components.url!)
        request.httpMethod = "GET"
        request.setValue(anonKey, forHTTPHeaderField: "apikey")
        request.setValue("Bearer \(jwt)", forHTTPHeaderField: "Authorization")

        let (data, response): (Data, URLResponse)
        do {
            (data, response) = try await Self.bodyPhotoSession.data(for: request)
        } catch {
            throw ServiceError.networkError(underlying: error)
        }
        guard let http = response as? HTTPURLResponse else {
            throw ServiceError.parseError(message: "Invalid response type")
        }
        if http.statusCode == 404 {
            return nil
        }
        guard (200..<300).contains(http.statusCode) else {
            throw ServiceError.serverError(
                statusCode: http.statusCode,
                message: "Couldn’t load recovery metrics"
            )
        }
        return try GarminDailyMetric.decodeList(from: data).first
    }
}

/// A rolling day of Garmin Connect readings. Only the display preference persists.
struct GarminHealth {
    let sleepMinutes: Int?
    let pulse: Pulse?

    struct Pulse: Equatable {
        let bpm: Int
        let time: Date
    }

    static func preferenceKey(_ userID: String) -> String {
        "shudo.garmin.show.\(userID)"
    }

    static func isGarmin(_ identifier: String) -> Bool {
        identifier == "com.garmin.connect.mobile"
    }

    private static let heartRate = HKQuantityType(.heartRate)
    private static let sleep = HKCategoryType(.sleepAnalysis)

    static func requestAccess() async throws {
        try await HKHealthStore().requestAuthorization(toShare: [], read: [heartRate, sleep])
    }

    static func read(now: Date = Date()) async throws -> GarminHealth {
        let store = HKHealthStore()
        let day = DateInterval(start: now.addingTimeInterval(-86400), end: now)
        let dates = HKQuery.predicateForSamples(withStart: day.start, end: day.end)
        let sleepPredicate = try await filter(.categorySample(type: sleep, predicate: dates), dates, store)
        let pulsePredicate = try await filter(.quantitySample(type: heartRate, predicate: dates), dates, store)
        var sleepMinutes: Int?
        if let sleepPredicate {
            let samples = try await HKSampleQueryDescriptor(
                predicates: [.categorySample(type: sleep, predicate: sleepPredicate)],
                sortDescriptors: []
            ).result(for: store)
            sleepMinutes = minutesAsleep(samples, within: day)
        }
        var pulse: Pulse?
        if let pulsePredicate {
            let samples = try await HKSampleQueryDescriptor(
                predicates: [.quantitySample(type: heartRate, predicate: pulsePredicate)],
                sortDescriptors: [SortDescriptor(\.endDate, order: .reverse)], limit: 1
            ).result(for: store)
            if let latest = samples.first {
                pulse = reading(latest, within: day)
            }
        }
        return GarminHealth(sleepMinutes: sleepMinutes, pulse: pulse)
    }

    /// Restrict the sample queries before HealthKit returns measurements.
    private static func filter<S: HKSample>(
        _ predicate: HKSamplePredicate<S>, _ dates: NSPredicate, _ store: HKHealthStore
    ) async throws -> NSPredicate? {
        let sources: [HKSource]
        do {
            sources = try await HKSourceQueryDescriptor(predicate: predicate).result(for: store)
        } catch let error as HKError where [
            HKError.Code.errorAuthorizationDenied, .errorAuthorizationNotDetermined, .errorNoData
        ].contains(error.code) {
            return nil
        }
        let garmin = Set(sources.filter { isGarmin($0.bundleIdentifier) })
        guard !garmin.isEmpty else { return nil }
        return NSCompoundPredicate(andPredicateWithSubpredicates: [dates, HKQuery.predicateForObjects(from: garmin)])
    }

    static func reading(_ sample: HKQuantitySample, within day: DateInterval) -> Pulse? {
        let bpm = sample.quantity.doubleValue(for: HKUnit.count().unitDivided(by: .minute()))
        guard day.contains(sample.endDate), let value = Int(exactly: bpm.rounded()), value > 0 else { return nil }
        return Pulse(bpm: value, time: sample.endDate)
    }

    /// Combine overlapping stages once and exclude awake and in-bed intervals.
    static func minutesAsleep(_ samples: [HKCategorySample], within day: DateInterval) -> Int? {
        var seconds: TimeInterval = 0
        var cursor = day.start
        for sample in samples.sorted(by: { $0.startDate < $1.startDate }) {
            guard let value = HKCategoryValueSleepAnalysis(rawValue: sample.value),
                  HKCategoryValueSleepAnalysis.allAsleepValues.contains(value) else { continue }
            let start = max(cursor, sample.startDate)
            let end = min(day.end, sample.endDate)
            guard end > start else { continue }
            seconds += end.timeIntervalSince(start)
            cursor = end
        }
        return seconds > 0 ? Int((seconds / 60).rounded()) : nil
    }
}
