import HealthKit
import SwiftUI

struct GarminHealthSetting: View {
    @AppStorage private var enabled: Bool
    @State private var requesting = false
    @State private var failed = false

    init(userID: String) {
        _enabled = AppStorage(wrappedValue: false, GarminHealth.preferenceKey(userID))
    }

    var body: some View {
        if HKHealthStore.isHealthDataAvailable() {
            SettingsGroup(label: "Apple Health") {
                SettingsToggleRow(isOn: Binding(get: { enabled }, set: update)) {
                    SettingsRowTitle(
                        title: "Show Garmin in Body",
                        subtitle: failed
                            ? "Check Health access for Shudo and try again."
                            : "Read sleep and heart rate from Garmin Connect. Readings stay on this iPhone."
                    )
                }
                .disabled(requesting)
            }
        }
    }

    private func update(_ active: Bool) {
        failed = false
        guard active else { enabled = false; return }
        requesting = true
        Task {
            defer { requesting = false }
            do {
                try await GarminHealth.requestAccess()
                enabled = true
            } catch {
                failed = true
            }
        }
    }
}

struct GarminHealthSummary: View {
    private let userID: String
    private let metricLoader: (@Sendable () async throws -> GarminDailyMetric?)?

    @AppStorage private var enabled: Bool
    @Environment(\.scenePhase) private var scenePhase
    @State private var syncedMetric: GarminDailyMetric?
    @State private var readings: GarminHealth?
    @State private var healthKitFailed = false
    @State private var refresh = 0

    init(
        userID: String,
        metricLoader: (@Sendable () async throws -> GarminDailyMetric?)? = nil
    ) {
        self.userID = userID
        self.metricLoader = metricLoader
        _enabled = AppStorage(wrappedValue: false, GarminHealth.preferenceKey(userID))
    }

    private var showsHealthKitFallback: Bool {
        syncedMetric == nil && enabled && HKHealthStore.isHealthDataAvailable()
    }

    var body: some View {
        Group {
            if let metric = syncedMetric {
                syncedRecoveryView(metric)
            } else if showsHealthKitFallback {
                healthKitFallbackView
            }
        }
        .task(id: refresh) {
            await load()
        }
        .onChange(of: scenePhase) { _, state in
            if state == .active { refresh += 1 }
        }
        .onDisappear {
            syncedMetric = nil
            readings = nil
        }
    }

    // MARK: Vault-synced recovery block

    private func syncedRecoveryView(_ metric: GarminDailyMetric) -> some View {
        VStack(alignment: .leading, spacing: Design.Space.m) {
            BodyCardHeader(title: "Recovery") {
                HStack(spacing: Design.Space.xs) {
                    if let label = metric.stateLabel {
                        Text(label)
                            .font(Design.Typeface.text(.caption, weight: .medium))
                            .foregroundStyle(stateColor(metric.state))
                    }
                    refreshButton
                }
            }

            VStack(alignment: .leading, spacing: Design.Space.s) {
                if let sleep = metric.sleepText {
                    metricRow(
                        label: "Sleep",
                        value: sleep,
                        detail: metric.sleepScore.map { "score \($0)" },
                        systemImage: "moon.fill"
                    )
                }
                if let hrv = metric.hrvText {
                    metricRow(
                        label: "Overnight HRV",
                        value: hrv,
                        detail: nil,
                        systemImage: "waveform.path.ecg"
                    )
                }
                if let rhr = metric.rhrText {
                    metricRow(
                        label: "Resting HR",
                        value: rhr,
                        detail: nil,
                        systemImage: "heart.fill"
                    )
                }
                if let battery = metric.bodyBatteryText {
                    metricRow(
                        label: "Body Battery",
                        value: battery,
                        detail: nil,
                        systemImage: "bolt.fill"
                    )
                }
            }

            if metric.isFlagged {
                let flags = metric.formattedFlags
                let note = !metric.summary.isEmpty
                    ? metric.summary
                    : flags.joined(separator: " · ")
                if !note.isEmpty {
                    Text(note)
                        .font(Design.Typeface.text(.footnote))
                        .foregroundStyle(Design.Color.textSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            HStack(spacing: Design.Space.xs) {
                Text(BodyDayLabel.short(metric.localDay))
                Circle()
                    .fill(Design.Color.textTertiary)
                    .frame(width: 3, height: 3)
                    .accessibilityHidden(true)
                Text("Synced \(metric.syncedAt, style: .relative) ago")
            }
            .font(Design.Typeface.text(.caption2))
            .foregroundStyle(Design.Color.textTertiary)
            .monospacedDigit()
        }
        .privacySensitive()
    }

    private func metricRow(
        label: String,
        value: String,
        detail: String?,
        systemImage: String
    ) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: Design.Space.s) {
            Image(systemName: systemImage)
                .font(Design.Typeface.text(.caption))
                .foregroundStyle(Design.Color.textTertiary)
                .frame(width: 16, alignment: .center)
                .accessibilityHidden(true)
            Text(label)
                .font(Design.Typeface.text(.subheadline))
                .foregroundStyle(Design.Color.textSecondary)
            Spacer(minLength: Design.Space.s)
            HStack(alignment: .firstTextBaseline, spacing: Design.Space.xs) {
                Text(value)
                    .font(Design.Typeface.numeral(.subheadline, weight: .medium))
                    .foregroundStyle(Design.Color.textPrimary)
                if let detail {
                    Text(detail)
                        .font(Design.Typeface.text(.caption))
                        .foregroundStyle(Design.Color.textTertiary)
                }
            }
            .monospacedDigit()
        }
        .accessibilityElement(children: .combine)
    }

    private func stateColor(_ state: GarminDailyMetric.State) -> Color {
        switch state {
        case .depleted: Design.Color.danger
        case .taxed, .recovering, .stale: Design.Color.warning
        case .normal: Design.Color.textSecondary
        }
    }

    // MARK: On-device Apple HealthKit fallback

    private var healthKitFallbackView: some View {
        VStack(alignment: .leading, spacing: Design.Space.s) {
            HStack {
                SettingsSectionLabel(text: "Garmin")
                Spacer()
                refreshButton
            }
            if let readings {
                if let minutes = readings.sleepMinutes {
                    Label("Sleep in 24h · \(minutes / 60)h \(minutes % 60)m", systemImage: "moon.fill")
                }
                if let pulse = readings.pulse {
                    Label("\(pulse.bpm) bpm · \(pulse.time, style: .relative) ago", systemImage: "heart.fill")
                }
                if readings.sleepMinutes == nil || readings.pulse == nil {
                    Text("Missing readings? Sync Garmin Connect, then check access for Connect and Shudo in Apple Health.")
                        .font(Design.Typeface.text(.footnote))
                        .foregroundStyle(Design.Color.textSecondary)
                }
            } else if healthKitFailed {
                Text("Could not read Garmin data. Check access in Apple Health and refresh.")
                    .font(Design.Typeface.text(.footnote))
            } else {
                ProgressView("Reading Apple Health")
            }
        }
        .font(Design.Typeface.text(.body))
        .monospacedDigit()
        .foregroundStyle(Design.Color.textPrimary)
        .privacySensitive()
    }

    private var refreshButton: some View {
        Button {
            refresh += 1
        } label: {
            Image(systemName: "arrow.clockwise")
                .font(Design.Typeface.text(.footnote))
                .frame(width: 44, height: 44)
        }
        .accessibilityLabel("Refresh Garmin readings")
        .foregroundStyle(Design.Color.textSecondary)
    }

    // MARK: Loading

    private func load() async {
        let fetched = await loadVaultMetric()
        guard !Task.isCancelled else { return }
        if let fetched {
            syncedMetric = fetched
            readings = nil
            healthKitFailed = false
            return
        }
        syncedMetric = nil
        guard enabled, HKHealthStore.isHealthDataAvailable() else {
            readings = nil
            healthKitFailed = false
            return
        }
        do {
            let result = try await GarminHealth.read()
            try Task.checkCancellation()
            readings = result
            healthKitFailed = false
        } catch {
            guard !Task.isCancelled else { return }
            readings = nil
            healthKitFailed = true
        }
    }

    private func loadVaultMetric() async -> GarminDailyMetric? {
        if let metricLoader {
            return try? await metricLoader()
        }
        guard AuthSessionManager.shared.userId != nil else { return nil }
        return try? await SupabaseService().fetchLatestGarminDailyMetric(userId: userID)
    }
}
