import Foundation
import HealthKit
import Testing

@testable import shudo

struct GarminHealthTests {
    private let anchor = Date(timeIntervalSince1970: 1_800_000_000)
    private var day: DateInterval { DateInterval(start: anchor, duration: 86400) }

    private func stage(_ value: HKCategoryValueSleepAnalysis, _ start: Int, _ end: Int) -> HKCategorySample {
        HKCategorySample(
            type: HKCategoryType(.sleepAnalysis), value: value.rawValue,
            start: anchor.addingTimeInterval(Double(start) * 60),
            end: anchor.addingTimeInterval(Double(end) * 60)
        )
    }

    @Test func onlyGarminConnectIsEligible() {
        #expect(GarminHealth.isGarmin("com.garmin.connect.mobile"))
        #expect(!GarminHealth.isGarmin("com.garmin.connect.mobile.other"))
        #expect(!GarminHealth.isGarmin("com.apple.health"))
        #expect(GarminHealth.preferenceKey("a") != GarminHealth.preferenceKey("b"))
    }

    @Test func overlappingSleepAndDuplicatesCountOnce() {
        let samples = [
            stage(.asleepREM, 105, 180), stage(.asleepUnspecified, -15, 90),
            stage(.awake, 90, 105), stage(.asleepDeep, 30, 90),
            stage(.asleepCore, 1400, 1460), stage(.asleepCore, 1400, 1460), stage(.inBed, 0, 200)
        ]
        #expect(GarminHealth.minutesAsleep(samples, within: day) == 205)
    }

    @Test func missingOrOutOfRangeSleepStaysUnknown() {
        #expect(GarminHealth.minutesAsleep([], within: day) == nil)
        let samples = [stage(.awake, 40, 50), stage(.inBed, 0, 70), stage(.asleepCore, -120, -50)]
        #expect(GarminHealth.minutesAsleep(samples, within: day) == nil)
    }

    @Test func pulsePreservesMeasurementTimeAndRejectsStaleReadings() {
        let time = anchor.addingTimeInterval(600)
        let sample = HKQuantitySample(
            type: HKQuantityType(.heartRate),
            quantity: HKQuantity(unit: HKUnit.count().unitDivided(by: .minute()), doubleValue: 62.8),
            start: time, end: time
        )
        #expect(GarminHealth.reading(sample, within: day) == GarminHealth.Pulse(bpm: 63, time: time))
        #expect(GarminHealth.reading(sample, within: DateInterval(start: day.end, duration: 86400)) == nil)
    }

    @Test func garminDailyMetricDecodesFullSupabaseRowAndFormatsRecovery() throws {
        let json = """
        [
          {
            "user_id": "6327f491-5e4a-415f-b174-fcc67bb9bf16",
            "local_day": "2026-12-25",
            "synced_at": "2026-12-25T12:15:30.123456+00:00",
            "source": "omarchy-healthd",
            "worn_overnight": true,
            "sleep_minutes": 448,
            "sleep_deep_minutes": 82,
            "sleep_rem_minutes": 96,
            "sleep_light_minutes": 270,
            "sleep_awake_minutes": 18,
            "sleep_score": 81,
            "sleep_midpoint_min": 215,
            "sleep_midpoint_drift_min": 12,
            "sleep_debt_3d_min": 45,
            "hrv_overnight_ms": 62.4,
            "hrv_baseline_30d_ms": 64.0,
            "hrv_mad_30d": -0.3,
            "hrv_low_streak_days": 0,
            "rhr_bpm": 49,
            "rhr_delta_14d_bpm": 1.0,
            "resp_median_brpm": 13.8,
            "resp_delta_14d_brpm": 0.2,
            "body_battery_peak": 88,
            "body_battery_low": 31,
            "stress_median": 24,
            "spo2_median": 97.5,
            "latest_hr_bpm": 54,
            "latest_hr_at": "2026-12-25T12:10:00Z",
            "training_load_acute_7d": 320.0,
            "training_load_chronic_28d": 295.0,
            "training_acwr": 1.08,
            "state": "normal",
            "flags": [],
            "summary": "sleep 7.5h (+12m drift), hrv -0.3mad, rhr +1bpm",
            "raw_blob_count": 4
          }
        ]
        """
        let decoded = try GarminDailyMetric.decodeList(from: Data(json.utf8))
        #expect(decoded.count == 1)
        let metric = try #require(decoded.first)
        #expect(metric.localDay == "2026-12-25")
        #expect(metric.state == .normal)
        #expect(!metric.isFlagged)
        #expect(metric.stateLabel == nil)
        #expect(metric.sleepText == "7h 28m")
        #expect(metric.hrvText == "62 ms (-2)")
        #expect(metric.rhrText == "49 bpm (+1)")
        #expect(metric.bodyBatteryText == "88 peak · 31 low")
        #expect(metric.latestHrBpm == 54)
        #expect(metric.latestHrAt != nil)
        #expect(!metric.isStale(relativeTo: metric.syncedAt.addingTimeInterval(3600)))
        #expect(metric.isStale(relativeTo: metric.syncedAt.addingTimeInterval(7 * 3600)))

        // Round-trip Codable preserves equality (at whole-second ISO precision).
        let encoded = try GarminDailyMetric.makeEncoder().encode([metric])
        let roundTripped = try #require(try GarminDailyMetric.decodeList(from: encoded).first)
        #expect(roundTripped.localDay == metric.localDay)
        #expect(roundTripped.sleepMinutes == metric.sleepMinutes)
        #expect(roundTripped.hrvOvernightMs == metric.hrvOvernightMs)
        #expect(roundTripped.state == metric.state)
    }

    @Test func garminDailyMetricHandlesNullableColumnsAndFlaggedStates() throws {
        let json = """
        [
          {
            "user_id": "6327f491-5e4a-415f-b174-fcc67bb9bf16",
            "local_day": "2026-12-26",
            "synced_at": "2026-12-26T08:00:00Z",
            "source": "omarchy-healthd",
            "worn_overnight": false,
            "sleep_minutes": null,
            "sleep_deep_minutes": null,
            "sleep_rem_minutes": null,
            "sleep_light_minutes": null,
            "sleep_awake_minutes": null,
            "sleep_score": null,
            "sleep_midpoint_min": null,
            "sleep_midpoint_drift_min": null,
            "sleep_debt_3d_min": null,
            "hrv_overnight_ms": 48.0,
            "hrv_baseline_30d_ms": null,
            "hrv_mad_30d": null,
            "hrv_low_streak_days": 2,
            "rhr_bpm": 54,
            "rhr_delta_14d_bpm": 0.2,
            "resp_median_brpm": null,
            "resp_delta_14d_brpm": null,
            "body_battery_peak": 56,
            "body_battery_low": null,
            "stress_median": null,
            "spo2_median": null,
            "latest_hr_bpm": null,
            "latest_hr_at": null,
            "training_load_acute_7d": null,
            "training_load_chronic_28d": null,
            "training_acwr": null,
            "state": "taxed",
            "flags": ["hrv_low_2d", "sleep_debt"],
            "summary": "low HRV for two nights",
            "raw_blob_count": 2
          }
        ]
        """
        let metric = try #require(try GarminDailyMetric.decodeList(from: Data(json.utf8)).first)
        #expect(metric.state == .taxed)
        #expect(metric.isFlagged)
        #expect(metric.stateLabel == "Taxed")
        #expect(metric.formattedFlags == ["hrv low 2d", "sleep debt"])
        #expect(metric.sleepText == nil)
        #expect(metric.hrvText == "48 ms")
        #expect(metric.rhrText == "54 bpm")
        #expect(metric.bodyBatteryText == "56 peak")
    }
}
