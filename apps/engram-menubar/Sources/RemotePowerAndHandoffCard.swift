import SwiftUI

struct HandoffHostTarget: Decodable, Identifiable, Equatable {
    let id: String
    let label: String
    let kind: String?
    let provider: String?
    let status: String?
    let online: Bool

    init(
        id: String,
        label: String,
        kind: String? = nil,
        provider: String? = nil,
        status: String? = nil,
        online: Bool = false
    ) {
        self.id = id
        self.label = label
        self.kind = kind
        self.provider = provider
        self.status = status
        self.online = online
    }

    private enum CodingKeys: String, CodingKey {
        case id, hostId, label, name, displayName, kind, type, provider, status, online, connected, available
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let rawID = try c.decodeIfPresent(String.self, forKey: .id)
            ?? c.decode(String.self, forKey: .hostId)
        id = rawID
        label = try c.decodeIfPresent(String.self, forKey: .label)
            ?? c.decodeIfPresent(String.self, forKey: .displayName)
            ?? c.decodeIfPresent(String.self, forKey: .name)
            ?? rawID
        let decodedProvider = try c.decodeIfPresent(String.self, forKey: .provider)
        provider = decodedProvider
        let decodedStatus = try c.decodeIfPresent(String.self, forKey: .status)
        status = decodedStatus
        kind = try c.decodeIfPresent(String.self, forKey: .kind)
            ?? c.decodeIfPresent(String.self, forKey: .type)
            ?? decodedProvider
        if let explicitOnline = try c.decodeIfPresent(Bool.self, forKey: .online)
            ?? c.decodeIfPresent(Bool.self, forKey: .connected)
            ?? c.decodeIfPresent(Bool.self, forKey: .available) {
            online = explicitOnline
        } else if let statusLower = decodedStatus?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
            online = statusLower == "running" || statusLower == "online" || statusLower == "connected"
        } else {
            online = false
        }
    }

    var kindCaption: String? {
        switch (kind ?? provider)?.lowercased() {
        case "cloud", "cloudrun", "cloud_computer", "cloud-computer":
            return "Cloud"
        case "always_on", "always-on", "host", "desktop", "mac", "linux", "ssh_host", "paired":
            return "Always-on"
        default:
            return nil
        }
    }
}

struct HandoffTargetsResponse: Decodable, Equatable {
    let ok: Bool?
    let targets: [HandoffHostTarget]
    let error: String?

    private enum CodingKeys: String, CodingKey {
        case ok, targets, hosts, error
    }

    init(ok: Bool? = true, targets: [HandoffHostTarget], error: String? = nil) {
        self.ok = ok
        self.targets = targets
        self.error = error
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = try c.decodeIfPresent(Bool.self, forKey: .ok)
        targets = try c.decodeIfPresent([HandoffHostTarget].self, forKey: .targets)
            ?? c.decodeIfPresent([HandoffHostTarget].self, forKey: .hosts)
            ?? []
        error = try c.decodeIfPresent(String.self, forKey: .error)
    }

    static func decode(from data: Data) throws -> HandoffTargetsResponse {
        if let wrapped = try? JSONDecoder().decode(HandoffTargetsResponse.self, from: data) {
            return wrapped
        }
        let array = try JSONDecoder().decode([HandoffHostTarget].self, from: data)
        return HandoffTargetsResponse(ok: true, targets: array)
    }
}

struct HandoffDispatchResponse: Decodable, Equatable {
    let ok: Bool?
    let handoffId: String?
    let status: String?
    let dispatchedCount: Int?
    let dispatched: Int?
    let count: Int?
    let errors: [String]?
    let message: String?
    let error: String?

    private enum CodingKeys: String, CodingKey {
        case ok, handoffId, status, dispatchedCount, dispatched, count, errors, message, error
    }

    private struct ErrorItem: Decodable {
        let error: String?
        let message: String?
        let repo: String?
        let runtime: String?
    }

    init(
        ok: Bool? = nil,
        handoffId: String? = nil,
        status: String? = nil,
        dispatchedCount: Int? = nil,
        dispatched: Int? = nil,
        count: Int? = nil,
        errors: [String]? = nil,
        message: String? = nil,
        error: String? = nil
    ) {
        self.ok = ok
        self.handoffId = handoffId
        self.status = status
        self.dispatchedCount = dispatchedCount
        self.dispatched = dispatched
        self.count = count
        self.errors = errors
        self.message = message
        self.error = error
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = try c.decodeIfPresent(Bool.self, forKey: .ok)
        handoffId = try c.decodeIfPresent(String.self, forKey: .handoffId)
        status = try c.decodeIfPresent(String.self, forKey: .status)
        dispatchedCount = try c.decodeIfPresent(Int.self, forKey: .dispatchedCount)
        dispatched = try c.decodeIfPresent(Int.self, forKey: .dispatched)
        count = try c.decodeIfPresent(Int.self, forKey: .count)
        message = try c.decodeIfPresent(String.self, forKey: .message)
        error = try c.decodeIfPresent(String.self, forKey: .error)
        if let strings = try? c.decodeIfPresent([String].self, forKey: .errors) {
            errors = strings
        } else if let objects = try? c.decodeIfPresent([ErrorItem].self, forKey: .errors) {
            errors = objects.compactMap { item in
                let msg = item.error ?? item.message
                if let repo = item.repo, let msg { return "\(repo): \(msg)" }
                if let runtime = item.runtime, let msg { return "\(runtime): \(msg)" }
                return msg
            }
        } else {
            errors = nil
        }
    }

    var resolvedDispatchedCount: Int? {
        dispatchedCount ?? dispatched ?? count
    }
}

struct HandoffSettingsResponse: Decodable, Equatable {
    let ok: Bool?
    let acceptHandoffs: Bool

    private enum CodingKeys: String, CodingKey {
        case ok, acceptHandoffs
    }

    init(ok: Bool? = true, acceptHandoffs: Bool = false) {
        self.ok = ok
        self.acceptHandoffs = acceptHandoffs
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = try c.decodeIfPresent(Bool.self, forKey: .ok)
        acceptHandoffs = try c.decodeIfPresent(Bool.self, forKey: .acceptHandoffs) ?? false
    }
}

struct RemotePowerAndHandoffCard: View {
    let keepAwakeEnabled: Bool
    let keepAwakeStatusText: String
    let keepAwakeError: String?
    let activeSessionCount: Int
    let autoHandoffOnSleep: Bool
    let targets: [HandoffHostTarget]
    let selectedTargetId: String?
    let isLoadingTargets: Bool
    let isDispatching: Bool
    let handoffUnavailable: Bool
    let handoffStatusMessage: String?
    let handoffError: String?
    var acceptIncomingHandoffs: Bool = false
    var isUpdatingAcceptHandoffs: Bool = false
    var handoffSettingsUnavailable: Bool = false
    let onToggleKeepAwake: (Bool) -> Void
    let onToggleAutoHandoff: (Bool) -> Void
    let onSelectTarget: (String) -> Void
    let onDispatchNow: () -> Void
    let onRetryTargets: () -> Void
    var onToggleAcceptIncomingHandoffs: ((Bool) -> Void)? = nil

    @Environment(\.displayScale) private var scale

    private var hasTargets: Bool { !targets.isEmpty && !handoffUnavailable }

    private var selectedTarget: HandoffHostTarget? {
        guard let selectedTargetId else { return nil }
        return targets.first(where: { $0.id == selectedTargetId })
    }

    private var isAwakeLive: Bool {
        keepAwakeEnabled && activeSessionCount > 0 && keepAwakeError == nil
    }

    private var keepAwakeSubtitleColor: Color {
        if keepAwakeError != nil { return EdithBrand.warning }
        if isAwakeLive { return EdithBrand.accent }
        return EdithBrand.muted
    }

    private var handoffSubtitle: String {
        if isDispatching { return "Dispatching active sessions…" }
        if isLoadingTargets { return "Checking paired hosts…" }
        if handoffUnavailable { return "Update daemon or pair another host to enable handoff." }
        if handoffError != nil { return "Couldn’t verify handoff targets" }
        if targets.isEmpty { return "Update daemon or pair another host to enable handoff." }
        if autoHandoffOnSleep { return "Armed for sleep · 3s dispatch budget" }
        return "Transfer live sessions when Mac sleeps"
    }

    private var handoffSubtitleColor: Color {
        if isDispatching || isLoadingTargets || handoffUnavailable || targets.isEmpty {
            return EdithBrand.muted
        }
        if handoffError != nil { return EdithBrand.danger }
        if autoHandoffOnSleep { return EdithBrand.accent }
        return EdithBrand.muted
    }

    private var canDispatchNow: Bool {
        hasTargets && selectedTarget != nil && activeSessionCount > 0 && !isDispatching
    }

    var body: some View {
        let hairline = 1 / max(1, scale)

        EdithCard(fill: .raised, tone: .neutral, padding: EdithTokens.Space.md, spacing: EdithTokens.Space.sm) {
            // (a) Keep Mac awake
            HStack(alignment: .center, spacing: EdithTokens.Space.sm) {
                ZStack {
                    RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous)
                        .fill(EdithBrand.surface)
                        .overlay(
                            RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous)
                                .strokeBorder(EdithBrand.hairline, lineWidth: hairline)
                        )
                    Image(systemName: keepAwakeEnabled ? "bolt.fill" : "moon.zzz")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(isAwakeLive ? EdithBrand.accent : EdithBrand.muted)
                        .accessibilityHidden(true)
                }
                .frame(width: EdithTokens.Size.mark, height: EdithTokens.Size.mark)

                VStack(alignment: .leading, spacing: EdithTokens.Space.xxs) {
                    Text("Keep Mac awake")
                        .font(EdithTokens.Typography.bodyMedium)
                        .foregroundStyle(EdithBrand.ink)
                        .lineLimit(1)
                    Text(keepAwakeStatusText)
                        .font(EdithTokens.Typography.metadata)
                        .foregroundStyle(keepAwakeSubtitleColor)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                Toggle("Keep Mac awake", isOn: Binding(get: { keepAwakeEnabled }, set: onToggleKeepAwake))
                    .labelsHidden()
                    .toggleStyle(EdithToggleStyle(showLabel: false))
            }

            if let keepAwakeError, !keepAwakeError.isEmpty {
                EdithNotice(tone: .warning, title: "Sleep assertion unavailable", message: keepAwakeError)
            }

            EdithHairline()

            // (b) Hand off on sleep / lid close
            HStack(alignment: .center, spacing: EdithTokens.Space.sm) {
                ZStack {
                    RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous)
                        .fill(EdithBrand.surface)
                        .overlay(
                            RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous)
                                .strokeBorder(EdithBrand.hairline, lineWidth: hairline)
                        )
                    Image(systemName: "arrow.right.arrow.left")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(autoHandoffOnSleep && hasTargets ? EdithBrand.accent : EdithBrand.muted)
                        .accessibilityHidden(true)
                }
                .frame(width: EdithTokens.Size.mark, height: EdithTokens.Size.mark)

                VStack(alignment: .leading, spacing: EdithTokens.Space.xxs) {
                    Text("Hand off on sleep / lid close")
                        .font(EdithTokens.Typography.bodyMedium)
                        .foregroundStyle(EdithBrand.ink)
                        .lineLimit(1)
                    Text(handoffSubtitle)
                        .font(EdithTokens.Typography.metadata)
                        .foregroundStyle(handoffSubtitleColor)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                if isLoadingTargets {
                    EdithPixelLoader(
                        variant: .dots,
                        size: EdithTokens.Size.loader,
                        label: "Checking paired hosts"
                    )
                    .frame(width: 34, height: EdithTokens.Size.control, alignment: .center)
                } else {
                    Toggle(
                        "Hand off on sleep or lid close",
                        isOn: Binding(get: { autoHandoffOnSleep && hasTargets }, set: onToggleAutoHandoff)
                    )
                    .labelsHidden()
                    .toggleStyle(EdithToggleStyle(showLabel: false))
                    .disabled(!hasTargets || isDispatching)
                }
            }

            if hasTargets {
                HStack(spacing: EdithTokens.Space.xs) {
                    Circle()
                        .fill(selectedTarget?.online == true ? EdithBrand.success : EdithBrand.muted.opacity(0.45))
                        .frame(width: 6, height: 6)
                    Text("Target host")
                        .font(EdithTokens.Typography.metadata)
                        .foregroundStyle(EdithBrand.muted)
                        .lineLimit(1)
                    Spacer(minLength: EdithTokens.Space.xs)
                    NativeMenuButton {
                        targets.map { target in
                            let suffix = target.kindCaption.map { " (\($0))" } ?? ""
                            let state = target.online ? "" : " · offline"
                            return .item(
                                title: "\(target.label)\(suffix)\(state)",
                                checked: target.id == selectedTarget?.id,
                                disabled: isDispatching
                            ) {
                                onSelectTarget(target.id)
                            }
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Text(selectedTarget?.label ?? "Choose host")
                                .font(EdithTokens.Typography.compact)
                                .foregroundStyle(EdithBrand.ink)
                                .lineLimit(1)
                                .truncationMode(.tail)
                            Image(systemName: "chevron.up.chevron.down")
                                .font(.system(size: 9, weight: .semibold))
                                .foregroundStyle(EdithBrand.muted)
                                .accessibilityHidden(true)
                        }
                        .padding(.horizontal, 8)
                        .frame(height: 22)
                        .background(EdithBrand.raised, in: RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous)
                                .strokeBorder(EdithBrand.hairline, lineWidth: hairline)
                        )
                    }
                    .fixedSize(horizontal: true, vertical: true)
                    .disabled(isDispatching)
                }
                .padding(.horizontal, EdithTokens.Space.sm)
                .padding(.vertical, 5)
                .background(EdithBrand.surface, in: RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous)
                        .strokeBorder(EdithBrand.hairline, lineWidth: hairline)
                )

                HStack(spacing: EdithTokens.Space.sm) {
                    Text(
                        activeSessionCount == 0
                            ? "No live sessions to hand off"
                            : "\(activeSessionCount) live \(activeSessionCount == 1 ? "session" : "sessions") ready"
                    )
                    .font(EdithTokens.Typography.metadata)
                    .foregroundStyle(EdithBrand.muted)
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)

                    if isDispatching {
                        EdithPixelLoader(
                            variant: .drive,
                            size: EdithTokens.Size.loader,
                            label: "Handing off sessions"
                        )
                        .frame(height: 26, alignment: .center)
                    } else {
                        capsuleActionButton(
                            title: "Hand off active sessions",
                            accent: activeSessionCount > 0,
                            disabled: !canDispatchNow,
                            action: onDispatchNow
                        )
                    }
                }
            }

            if let handoffStatusMessage, !handoffStatusMessage.isEmpty {
                EdithNotice(tone: .accent, title: handoffStatusMessage)
            }

            if let handoffError, !handoffError.isEmpty, !handoffUnavailable {
                EdithNotice(tone: .danger, title: "Handoff error", message: handoffError) {
                    HStack {
                        Spacer()
                        capsuleActionButton(
                            title: "Retry",
                            accent: false,
                            disabled: isLoadingTargets || isDispatching,
                            action: onRetryTargets
                        )
                    }
                }
            }

            EdithHairline()

            // (c) Accept incoming handoffs (opt-in, OFF by default)
            HStack(alignment: .center, spacing: EdithTokens.Space.sm) {
                ZStack {
                    RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous)
                        .fill(EdithBrand.surface)
                        .overlay(
                            RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous)
                                .strokeBorder(EdithBrand.hairline, lineWidth: hairline)
                        )
                    Image(systemName: "tray.and.arrow.down")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(acceptIncomingHandoffs && !handoffSettingsUnavailable ? EdithBrand.accent : EdithBrand.muted)
                        .accessibilityHidden(true)
                }
                .frame(width: EdithTokens.Size.mark, height: EdithTokens.Size.mark)

                VStack(alignment: .leading, spacing: EdithTokens.Space.xxs) {
                    Text("Accept incoming handoffs")
                        .font(EdithTokens.Typography.bodyMedium)
                        .foregroundStyle(EdithBrand.ink)
                        .lineLimit(1)
                    Text(acceptHandoffsSubtitle)
                        .font(EdithTokens.Typography.metadata)
                        .foregroundStyle(acceptIncomingHandoffs && !handoffSettingsUnavailable ? EdithBrand.accent : EdithBrand.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                if isUpdatingAcceptHandoffs {
                    EdithPixelLoader(
                        variant: .dots,
                        size: EdithTokens.Size.loader,
                        label: "Updating handoff setting"
                    )
                    .frame(width: 34, height: EdithTokens.Size.control, alignment: .center)
                } else {
                    Toggle(
                        "Accept incoming handoffs",
                        isOn: Binding(
                            get: { acceptIncomingHandoffs && !handoffSettingsUnavailable },
                            set: { onToggleAcceptIncomingHandoffs?($0) }
                        )
                    )
                    .labelsHidden()
                    .toggleStyle(EdithToggleStyle(showLabel: false))
                    .disabled(handoffSettingsUnavailable || onToggleAcceptIncomingHandoffs == nil)
                }
            }
        }
        .fixedSize(horizontal: false, vertical: true)
    }

    private var acceptHandoffsSubtitle: String {
        if handoffSettingsUnavailable { return "Update daemon to allow incoming handoffs." }
        if isUpdatingAcceptHandoffs { return "Updating daemon setting…" }
        if acceptIncomingHandoffs { return "On · paired devices with Spawn can hand off here" }
        return "Off · ignores incoming handoffs"
    }

    private func capsuleActionButton(
        title: String,
        accent: Bool,
        disabled: Bool,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            Text(title)
                .font(EdithTokens.Typography.compact)
                .foregroundStyle(disabled ? EdithBrand.muted : (accent ? EdithBrand.accentInk : EdithBrand.ink))
                .lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)
                .padding(.horizontal, 12)
                .frame(height: 26)
                .background(
                    disabled ? EdithBrand.sunken : (accent ? EdithBrand.accent : EdithBrand.surface),
                    in: Capsule()
                )
                .overlay(
                    Capsule()
                        .strokeBorder(
                            disabled ? EdithBrand.hairline : (accent ? EdithBrand.accent : EdithBrand.inputBorder.opacity(0.65)),
                            lineWidth: 1
                        )
                )
        }
        .buttonStyle(.plain)
        .fixedSize(horizontal: true, vertical: true)
        .disabled(disabled)
    }
}
