import SwiftUI
import UIKit

struct AttentionRow: View {
    let headline: String
    let metadata: String
    var isCommand = false
    var actionable = true
    var brand: String? = nil

    var body: some View {
        HStack(alignment: .center, spacing: DS.s3) {
            BrandMark(
                name: brand,
                size: DS.markMD,
                fallbackGlyph: isCommand ? "terminal" : "inbox"
            )
            VStack(alignment: .leading, spacing: DS.s1) {
                Text(headline)
                    .font(isCommand ? Theme.mono.weight(.medium) : Theme.rowTitle)
                    .foregroundStyle(Theme.ink)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)

                HStack(spacing: DS.s2) {
                    StatusDot(
                        color: actionable ? Theme.accent : Theme.muted.opacity(0.65),
                        size: 6
                    )
                    Text(metadata)
                        .font(Theme.meta)
                        .foregroundStyle(Theme.muted)
                        .lineLimit(1)
                    if !actionable {
                        StatusPill(label: "Read-only", tone: .neutral, dot: false, compact: true)
                    }
                }
            }
            Spacer(minLength: DS.s1)
            Glyph("chevron-right", size: DS.iconSM)
                .foregroundStyle(Theme.muted)
        }
        .frame(maxWidth: .infinity, minHeight: 56, alignment: .leading)
        .padding(.vertical, DS.s2)
        .contentShape(Rectangle())
    }
}

struct AttentionInboxView: View {
    @EnvironmentObject private var model: AppModel
    @State private var filter: InboxFilter
    @State private var query = ""

    init(initialFilter: InboxFilter = .actionable) {
        _filter = State(initialValue: initialFilter)
    }

    private var trimmedQuery: String {
        query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    private func matches(_ values: String?...) -> Bool {
        guard !trimmedQuery.isEmpty else { return true }
        return values.compactMap { $0?.lowercased() }.contains { $0.contains(trimmedQuery) }
    }

    private var filteredGates: [LiveGateItem] {
        model.liveGates.filter { matches($0.gate.summary, $0.session.displayTitle, $0.session.id, $0.gate.repo) }
    }

    private var filteredRequests: [AttentionRequest] {
        let source: [AttentionRequest] = filter == .actionable
            ? model.actionableRequests
            : model.actionableRequests + model.passiveRequests
        return source.filter {
            matches($0.displayHeadline, $0.title, $0.summary, $0.commandPreview, $0.productDisplayName, $0.product, $0.project)
        }
    }

    private var totalAllCount: Int {
        model.actionableCount + model.passiveRequests.count
    }

    private var rowDividerInset: CGFloat {
        DS.s4 + DS.markMD + DS.s3
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: DS.s4) {
                Picker("Filter", selection: $filter) {
                    Text("Actionable (\(model.actionableCount))").tag(InboxFilter.actionable)
                    Text("All (\(totalAllCount))").tag(InboxFilter.all)
                }
                .pickerStyle(.segmented)

                if let error = model.refreshError {
                    Notice(text: error, icon: "circle-alert", tone: .danger, actionTitle: "Retry") {
                        Task { await model.refresh() }
                    }
                }

                if filteredGates.isEmpty && filteredRequests.isEmpty {
                    if trimmedQuery.isEmpty {
                        EmptyStateCard(
                            glyph: "inbox",
                            title: "All caught up",
                            message: filter == .actionable
                                ? "No live approvals or questions need a response right now."
                                : "Nothing waiting in your inbox right now.",
                            centered: true
                        )
                    } else {
                        EmptyStateCard(
                            glyph: "terminal",
                            title: "No matching requests",
                            message: "Try a different command, agent, or project name.",
                            actionTitle: "Clear search",
                            action: { query = "" },
                            centered: true
                        )
                    }
                } else {
                    GroupedListCard {
                        ForEach(Array(filteredGates.enumerated()), id: \.element.id) { index, item in
                            if index > 0 {
                                InsetDivider(inset: rowDividerInset)
                            }
                            NavigationLink(value: Destination.session(item.session.id, item.session.epoch)) {
                                AttentionRow(
                                    headline: item.gate.parsedSummary.body,
                                    metadata: [item.session.displayTitle, item.gate.shortRepoName].compactMap { $0 }.joined(separator: " · "),
                                    isCommand: item.gate.bodyIsCode,
                                    actionable: true,
                                    brand: item.session.displayTitle
                                )
                                .padding(.horizontal, DS.s4)
                            }
                            .buttonStyle(TactilePressStyle(cornerRadius: 0))
                        }

                        ForEach(Array(filteredRequests.enumerated()), id: \.element.id) { index, request in
                            if index > 0 || !filteredGates.isEmpty {
                                InsetDivider(inset: rowDividerInset)
                            }
                            NavigationLink(value: Destination.request(request.id)) {
                                AttentionRow(
                                    headline: request.displayHeadline,
                                    metadata: request.metadataLine,
                                    isCommand: request.isCommandHeadline,
                                    actionable: request.canDecide,
                                    brand: request.product
                                )
                                .padding(.horizontal, DS.s4)
                            }
                            .buttonStyle(TactilePressStyle(cornerRadius: 0))
                        }
                    }
                }
            }
            .padding(.horizontal, DS.s5)
            .padding(.vertical, DS.s4)
            .edithContentWidth()
        }
        .background(Theme.paper)
        .foregroundStyle(Theme.ink)
        .navigationTitle("Requests")
        .navigationBarTitleDisplayMode(.inline)
        .searchable(text: $query, prompt: "Search commands, agents, or projects")
        .refreshable { await model.refresh() }
    }
}

struct AttentionDetailView: View {
    let id: String
    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: DS.s4) {
                if let error = model.refreshError {
                    Notice(text: error, icon: "circle-alert", tone: .danger, actionTitle: "Retry") {
                        Task { await model.refresh() }
                    }
                }
                if let request = model.requests.first(where: { $0.id == id }) {
                    NativeReview(request: request)
                } else {
                    EmptyStateCard(
                        glyph: "inbox",
                        title: "Request no longer available",
                        message: "This request is no longer in your inbox. Check its status in the agent.",
                        actionTitle: "Go back",
                        action: { dismiss() },
                        centered: true
                    )
                }
            }
            .padding(.horizontal, DS.s5)
            .padding(.vertical, DS.s4)
            .edithContentWidth()
        }
        .background(Theme.paper)
        .foregroundStyle(Theme.ink)
        .navigationTitle("Review request")
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await model.refresh() }
    }
}

struct NativeReview: View {
    let request: AttentionRequest
    @EnvironmentObject private var model: AppModel
    @State private var note = ""
    @FocusState private var noteFocused: Bool

    private var busy: Bool { model.resolving != nil || model.refreshing }
    private var uncertain: Bool { model.uncertain.contains(request.id) }
    private var isPendingActionable: Bool { request.status == "pending" && request.canDecide }
    private var statusDisplay: (text: String, tone: StatusTone, pulsing: Bool) {
        switch request.status {
        case "decision_queued":
            ("Decision queued. Waiting for the agent.", .accent, false)
        case "decision_returned":
            ("Decision returned to the agent.", .success, false)
        case "acknowledged":
            ("The agent acknowledged the decision.", .success, false)
        case "response_window_ended":
            ("The response window ended.", .neutral, false)
        default:
            (request.status.replacingOccurrences(of: "_", with: " ").capitalized, .neutral, false)
        }
    }

    private var headerMetadata: String {
        let prefix = request.source == "native" ? "Native request" : "Agent report"
        return [prefix, request.productDisplayName, request.project, request.relativeAgeText()]
            .compactMap { value -> String? in
                guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
                    return nil
                }
                return trimmed
            }
            .joined(separator: " · ")
    }

    var body: some View {
        SurfaceCard(
            background: Theme.surface,
            borderColor: isPendingActionable ? Theme.warning.opacity(0.35) : Theme.line,
            borderWidth: isPendingActionable ? DS.borderWidth : DS.hairline,
            cornerRadius: DS.rPanel,
            padding: DS.s4
        ) {
            VStack(alignment: .leading, spacing: DS.s4) {
                HStack(alignment: .top, spacing: DS.s3) {
                    BrandMark(name: request.product, size: DS.markMD, fallbackGlyph: "inbox")
                    VStack(alignment: .leading, spacing: DS.s1) {
                        Text(request.title)
                            .font(Theme.sectionTitle)
                            .foregroundStyle(Theme.ink)
                            .fixedSize(horizontal: false, vertical: true)
                        Text(headerMetadata)
                            .font(Theme.meta)
                            .foregroundStyle(Theme.muted)
                        if let host = request.host, !host.isEmpty {
                            Text(host)
                                .font(Theme.monoSmall)
                                .foregroundStyle(Theme.ink3)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    Spacer(minLength: 0)
                }

                if request.status == "pending" && !request.canDecide {
                    StatusPill(label: "Read-only", tone: .neutral, icon: "eye", dot: false, compact: true)
                }

                if request.summary != request.title {
                    RichInlineText(request.summary)
                }

                if let reason = request.reason, !reason.isEmpty {
                    Text(reason)
                        .font(Theme.secondary)
                        .foregroundStyle(Theme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }

                if let cmd = request.commandPreview {
                    WrappedPayloadBlock(
                        text: cmd,
                        label: "command preview",
                        copyText: request.operationText.isEmpty ? nil : request.operationText,
                        copyTitle: "Copy operation",
                        copyAccessibilityLabel: "Copy verbatim operation details"
                    )
                    if !request.operationText.isEmpty {
                        DisclosureGroup("Operation details") {
                            WrappedPayloadBlock(
                                text: request.operationText,
                                label: "operation",
                                copyText: request.operationText
                            )
                            .padding(.top, DS.s2)
                        }
                        .font(Theme.meta)
                        .foregroundStyle(Theme.muted)
                        .tint(Theme.muted)
                    }
                } else if !request.operationText.isEmpty {
                    WrappedPayloadBlock(
                        text: request.operationText,
                        label: "operation",
                        copyText: request.operationText
                    )
                }

                if let digest = request.operationDigest {
                    DisclosureGroup("Operation digest") {
                        KeyValueRow(label: "SHA-256", value: digest, monospaced: true)
                            .padding(.top, DS.s2)
                    }
                    .font(Theme.meta)
                    .foregroundStyle(Theme.muted)
                    .tint(Theme.muted)
                }

                InsetDivider()

                if uncertain || model.refreshError != nil {
                    Button("Check status") { Task { await model.refresh() } }
                        .buttonStyle(SecondaryAction())
                        .disabled(busy)
                } else if model.resolving == request.id {
                    InlineLoader("Sending decision…")
                } else if request.status != "pending" {
                    let info = statusDisplay
                    StatusPill(label: info.text, tone: info.tone, dot: true, pulsing: info.pulsing)
                } else {
                    if request.canDecide && request.kind == "permission" {
                        RecessedTextInput(
                            placeholder: "Optional instructions",
                            text: $note,
                            focused: $noteFocused,
                            lineLimit: 1...6
                        )
                    }

                    if !request.nativeOptions.isEmpty {
                        VStack(spacing: DS.s2) {
                            ForEach(request.nativeOptions) { option in
                                optionCard(option)
                            }
                        }
                    }

                    if !request.canDecide {
                        Notice(
                            text: request.decisionUnavailableReason ?? "Read-only. Review this request in the agent.",
                            icon: "eye",
                            tone: .neutral
                        )
                    } else if request.kind == "question" {
                        RecessedTextInput(
                            placeholder: "Write a custom answer",
                            text: $note,
                            focused: $noteFocused,
                            lineLimit: 1...6
                        )
                        Button("Send reply") { submit("approve", "custom") }
                            .buttonStyle(PrimaryAction())
                            .disabled(busy || note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || note.utf16.count > 1000)
                    } else if request.interactiveOptions.isEmpty {
                        ApprovalActionPair(
                            denyTitle: "Deny",
                            approveTitle: "Approve once",
                            approveDisabled: false,
                            onDeny: { submit("deny") },
                            onApprove: { submit("approve") }
                        )
                        .disabled(busy || note.utf16.count > 1000)
                    }

                    if note.utf16.count > 1000 {
                        Notice(
                            text: "Keep your message within 1,000 characters.",
                            icon: "circle-alert",
                            tone: .warning
                        )
                    }
                }
            }
        }
    }

    private func optionCard(_ option: NativeOption) -> some View {
        let tone: StatusTone = option.tone == "danger" ? .danger : option.tone == "primary" ? .accent : .neutral
        let isDisabled = !option.interactive || !request.canDecide || busy || note.utf16.count > 1000

        return Button {
            submit(option.decision, option.id)
        } label: {
            HStack(alignment: .center, spacing: DS.s3) {
                VStack(alignment: .leading, spacing: DS.s1) {
                    Text(option.label)
                        .font(Theme.cardTitle)
                        .foregroundStyle(
                            !option.interactive
                                ? Theme.muted
                                : tone == .danger ? Theme.danger : tone == .accent ? Theme.accent : Theme.ink
                        )
                    if let description = option.description, !description.isEmpty {
                        Text(description)
                            .font(Theme.secondary)
                            .foregroundStyle(Theme.muted)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    if !option.interactive {
                        HStack(spacing: DS.s1) {
                            Glyph("lock", size: 11)
                                .foregroundStyle(Theme.muted)
                            Text("Available in the agent")
                                .font(Theme.micro)
                                .foregroundStyle(Theme.muted)
                        }
                        .padding(.top, 2)
                    }
                }
                Spacer(minLength: DS.s2)
                if option.interactive {
                    Glyph("chevron-right", size: DS.iconSM)
                        .foregroundStyle(
                            isDisabled ? Theme.muted : (tone == .danger ? Theme.danger : tone == .accent ? Theme.accent : Theme.muted)
                        )
                }
            }
            .multilineTextAlignment(.leading)
            .padding(DS.s3)
            .frame(maxWidth: .infinity, minHeight: DS.minTap, alignment: .leading)
            .contentShape(RoundedRectangle(cornerRadius: DS.rCard, style: .continuous))
        }
        .buttonStyle(OptionCardButtonStyle(tone: option.interactive ? tone : .neutral, disabled: isDisabled))
        .disabled(isDisabled)
    }

    private func submit(_ choice: String, _ option: String? = nil) {
        let input = request.kind == "question" && option != "custom" ? nil : note
        Task { await model.resolve(request, choice: choice, option: option, note: input) }
    }
}

struct GateReview: View {
    let session: LiveSession
    let gate: SessionGate
    @EnvironmentObject private var model: AppModel
    @EnvironmentObject private var relay: EdithRelaySession
    @State private var reply = ""
    @State private var sendState: SendState = .idle
    @FocusState private var replyFocused: Bool

    private enum SendState: Equatable {
        case idle
        case sending
        case sent
        case failed(String)
    }

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { time in
            let expired = time.date >= gate.expiresAt
            let isSending = sendState == .sending
            let isFailed: Bool = {
                if case .failed = sendState { return true }
                return false
            }()
            let isSent = (sendState == .sent || gate.submitted) && !isSending && !isFailed
            let pending = !expired && !isSending && !isFailed && !isSent
            let urgent = pending && gate.expiresAt.timeIntervalSince(time.date) < 60
            let dotColor = gate.kind == "Question" ? Theme.accent : Theme.warning

            SurfaceCard(
                background: Theme.surface,
                borderColor: pending ? Theme.warning.opacity(0.35) : Theme.line,
                borderWidth: pending ? DS.borderWidth : DS.hairline,
                cornerRadius: DS.rPanel,
                padding: DS.s4
            ) {
                VStack(alignment: .leading, spacing: DS.s3 + 2) {
                    VStack(alignment: .leading, spacing: DS.s1 + 2) {
                        HStack(spacing: DS.s2) {
                            StatusDot(color: isFailed ? Theme.danger : dotColor, size: 8, pulsing: false)
                            Text(gate.displayKindTitle)
                                .font(Theme.cardTitle)
                                .foregroundStyle(Theme.ink)
                            if let badge = gate.toolBadge {
                                Text(badge)
                                    .font(Theme.monoSmall.weight(.medium))
                                    .foregroundStyle(Theme.muted)
                                    .padding(.horizontal, 7)
                                    .padding(.vertical, 3)
                                    .background(Theme.sunken, in: Capsule())
                                    .overlay {
                                        Capsule().strokeBorder(Theme.line, lineWidth: DS.hairline)
                                    }
                            }
                            Spacer(minLength: DS.s1)
                            if pending {
                                Text(gate.expiresAt, style: .timer)
                                    .font(Theme.micro.monospacedDigit())
                                    .foregroundStyle(urgent ? Theme.warning : Theme.muted)
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 4)
                                    .background(urgent ? Theme.warningTint : Theme.sunken, in: Capsule())
                                    .overlay {
                                        Capsule()
                                            .strokeBorder(urgent ? Theme.warning.opacity(0.32) : Theme.line, lineWidth: DS.hairline)
                                    }
                            }
                        }

                        if let repoName = gate.shortRepoName {
                            HStack(spacing: DS.s1 + 1) {
                                Glyph("terminal", size: DS.iconSM)
                                    .foregroundStyle(Theme.muted)
                                Text(repoName)
                                    .font(Theme.meta)
                                    .foregroundStyle(Theme.muted)
                                    .lineLimit(1)
                            }
                        }
                    }

                    // Compact approval timeline indicator
                    statusTimeline(expired: expired, sendState: sendState, submitted: gate.submitted)

                    if !gate.taint.isEmpty {
                        Notice(
                            text: "Untrusted input · \(gate.taint)",
                            icon: "triangle-alert",
                            tone: .warning
                        )
                    }

                    if gate.bodyIsCode {
                        WrappedPayloadBlock(
                            text: gate.parsedSummary.body,
                            label: gate.toolBadge,
                            copyText: gate.parsedSummary.body
                        )
                    } else {
                        RichInlineText(gate.parsedSummary.body)
                    }

                    if expired {
                        VStack(alignment: .leading, spacing: DS.s2) {
                            StatusPill(label: "Response window ended", tone: .neutral, compact: true)
                            if case .failed(let message) = sendState {
                                Notice(text: message, icon: "circle-alert", tone: .danger)
                            }
                        }
                    } else if isSending {
                        InlineLoader("Sending decision…")
                    } else if case .failed(let message) = sendState {
                        if relay.permits(.decide(gate, .deny), in: session) {
                            Notice(
                                text: message,
                                icon: "circle-alert",
                                tone: .danger,
                                actionTitle: "Try again"
                            ) {
                                sendState = .idle
                            }
                        } else {
                            Notice(
                                text: message,
                                icon: "circle-alert",
                                tone: .danger,
                                actionTitle: "Refresh"
                            ) {
                                Task { await model.refresh() }
                            }
                        }
                    } else if isSent {
                        InlineLoader("Waiting for confirmation on your Mac…")
                    } else if relay.permits(.decide(gate, .deny), in: session) {
                        VStack(alignment: .leading, spacing: DS.s3) {
                            if gate.kind == "Question" {
                                RecessedTextInput(
                                    placeholder: "Write your reply…",
                                    text: $reply,
                                    focused: $replyFocused,
                                    lineLimit: 1...5
                                )
                            }
                            ApprovalActionPair(
                                denyTitle: "Deny",
                                approveTitle: gate.kind == "Question" ? "Reply" : "Approve once",
                                approveDisabled: gate.kind == "Question" && reply.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                                onDeny: { submit(.deny) },
                                onApprove: {
                                    if gate.kind == "Question" {
                                        submit(.reply(reply))
                                    } else {
                                        submit(.approve)
                                    }
                                }
                            )
                        }
                    } else {
                        HStack(spacing: DS.s2) {
                            Glyph("lock", size: DS.iconSM)
                                .foregroundStyle(Theme.muted)
                            Text("Review this request on your Mac.")
                                .font(Theme.secondary)
                                .foregroundStyle(Theme.muted)
                        }
                    }

                    InsetDivider()

                    DisclosureGroup("Verification details") {
                        VStack(alignment: .leading, spacing: DS.s3) {
                            if let repo = gate.repo, !repo.isEmpty {
                                KeyValueRow(label: "Path", value: repo, monospaced: true)
                            }
                            KeyValueRow(
                                label: "Operation digest",
                                value: Data(gate.digest).gatewayHex,
                                monospaced: true
                            )
                        }
                        .padding(.top, DS.s2)
                    }
                    .font(Theme.meta)
                    .foregroundStyle(Theme.muted)
                    .tint(Theme.muted)
                }
            }
        }
    }

    private func statusTimeline(expired: Bool, sendState: SendState, submitted: Bool) -> some View {
        let currentLabel: String
        let currentColor: Color
        if expired {
            currentLabel = "Expired"
            currentColor = Theme.muted
        } else if sendState == .sending {
            currentLabel = "Sending decision…"
            currentColor = Theme.accent
        } else if case .failed = sendState {
            currentLabel = "Send failed"
            currentColor = Theme.danger
        } else if sendState == .sent || submitted {
            currentLabel = "Sent to Mac"
            currentColor = Theme.accent
        } else {
            currentLabel = "Pending review"
            currentColor = Theme.warning
        }

        return VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: DS.s2) {
                StatusDot(color: currentColor, size: 7, pulsing: false)
                    .frame(width: 10)
                Text(currentLabel)
                    .font(Theme.micro)
                    .foregroundStyle(currentColor)
            }
            Rectangle()
                .fill(Theme.line)
                .frame(width: 1.5, height: 10)
                .padding(.leading, 4.25)
                .accessibilityHidden(true)
            HStack(spacing: DS.s2) {
                Circle()
                    .fill(Theme.muted.opacity(0.55))
                    .frame(width: 6, height: 6)
                    .frame(width: 10)
                Text("Requested by \(session.displayTitle)")
                    .font(Theme.micro)
                    .foregroundStyle(Theme.muted)
                    .lineLimit(1)
            }
        }
        .accessibilityElement(children: .combine)
    }

    private func submit(_ choice: GateChoice) {
        sendState = .sending
        Task {
            let ok = await model.send(.decide(gate, choice), to: session)
            sendState = ok
                ? .sent
                : .failed("Could not confirm delivery. Check your connection and the session on your Mac.")
        }
    }
}

// MARK: - Shared Review Helpers

private struct ApprovalActionPair: View {
    let denyTitle: String
    let approveTitle: String
    let approveDisabled: Bool
    let onDeny: () -> Void
    let onApprove: () -> Void

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        if dynamicTypeSize.isAccessibilitySize {
            stacked
        } else {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: DS.s3) {
                    Button(denyTitle, action: onDeny)
                        .buttonStyle(DestructiveAction())
                        .frame(minWidth: 108, maxWidth: 132)
                    Button(approveTitle, action: onApprove)
                        .buttonStyle(PrimaryAction())
                        .disabled(approveDisabled)
                }
                stacked
            }
        }
    }

    private var stacked: some View {
        VStack(spacing: DS.s2) {
            Button(approveTitle, action: onApprove)
                .buttonStyle(PrimaryAction())
                .disabled(approveDisabled)
            Button(denyTitle, action: onDeny)
                .buttonStyle(DestructiveAction())
        }
    }
}

private struct RecessedTextInput: View {
    let placeholder: String
    @Binding var text: String
    var focused: FocusState<Bool>.Binding
    var lineLimit: ClosedRange<Int> = 1...5
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        TextField(placeholder, text: $text, axis: .vertical)
            .font(Theme.body)
            .foregroundStyle(Theme.ink)
            .lineLimit(lineLimit)
            .focused(focused)
            .padding(DS.s3)
            .frame(minHeight: DS.minTap)
            .background(Theme.surfaceField, in: RoundedRectangle(cornerRadius: DS.rControl, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: DS.rControl, style: .continuous)
                    .strokeBorder(
                        focused.wrappedValue ? Theme.accent : Theme.inputBorder,
                        lineWidth: focused.wrappedValue ? DS.focusWidth : DS.hairline
                    )
                    .allowsHitTesting(false)
            }
            .animation(reduceMotion ? nil : DS.fast, value: focused.wrappedValue)
    }
}

/// Recessed wrapped monospace payload container for approval commands and operation JSON.
/// Never clips trailing text off-screen horizontally; copies verbatim `copyText`.
private struct WrappedPayloadBlock: View {
    let text: String
    var label: String? = nil
    var copyText: String? = nil
    var copyTitle: String = "Copy"
    var copyAccessibilityLabel: String? = nil

    @State private var copied = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if label != nil || copyText != nil {
                HStack(spacing: DS.s2) {
                    if let label {
                        Text(label)
                            .font(Theme.monoSmall)
                            .foregroundStyle(Theme.muted)
                            .lineLimit(1)
                    }
                    Spacer(minLength: DS.s2)
                    if copyText != nil {
                        Button(action: copy) {
                            HStack(spacing: 4) {
                                if copied {
                                    Glyph("check", size: 12)
                                        .foregroundStyle(Theme.success)
                                }
                                Text(copied ? "Copied" : copyTitle)
                                    .font(Theme.micro)
                                    .foregroundStyle(copied ? Theme.success : Theme.muted)
                            }
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(Theme.surface, in: RoundedRectangle(cornerRadius: DS.rChip, style: .continuous))
                            .overlay {
                                RoundedRectangle(cornerRadius: DS.rChip, style: .continuous)
                                    .strokeBorder(Theme.line, lineWidth: DS.hairline)
                            }
                            .frame(minWidth: DS.minTap, minHeight: DS.minTap, alignment: .trailing)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(copied ? "Copied to clipboard" : (copyAccessibilityLabel ?? "Copy \(label ?? "code")"))
                    }
                }
                .padding(.horizontal, DS.s3)
                InsetDivider(color: Theme.line)
            }

            Text(text)
                .font(Theme.mono)
                .foregroundStyle(Theme.ink)
                .lineSpacing(3)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(DS.s3)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.sunken, in: RoundedRectangle(cornerRadius: DS.rControl, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: DS.rControl, style: .continuous)
                .strokeBorder(Theme.lineSoft, lineWidth: DS.hairline)
        }
    }

    private func copy() {
        guard let copyText else { return }
        UIPasteboard.general.string = copyText
        UINotificationFeedbackGenerator().notificationOccurred(.success)
        if reduceMotion {
            copied = true
        } else {
            withAnimation(DS.springContent) { copied = true }
        }
        Task {
            try? await Task.sleep(for: .seconds(1.8))
            if reduceMotion {
                copied = false
            } else {
                withAnimation(DS.fast) { copied = false }
            }
        }
    }
}

private struct OptionCardButtonStyle: ButtonStyle {
    let tone: StatusTone
    let disabled: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        let pressed = configuration.isPressed && !disabled
        let baseFill: Color = tone == .accent ? Theme.accentTint : tone == .danger ? Theme.dangerTint : Theme.surfaceInset
        let pressedFill: Color = tone == .accent ? Theme.accent.opacity(0.18) : tone == .danger ? Theme.danger.opacity(0.18) : Theme.pressBg
        let border: Color = tone == .accent ? Theme.accent.opacity(pressed ? 0.5 : 0.32) : tone == .danger ? Theme.danger.opacity(pressed ? 0.5 : 0.32) : (pressed ? Theme.hairlineStrong : Theme.line)

        configuration.label
            .background(
                pressed ? pressedFill : baseFill,
                in: RoundedRectangle(cornerRadius: DS.rCard, style: .continuous)
            )
            .overlay {
                RoundedRectangle(cornerRadius: DS.rCard, style: .continuous)
                    .strokeBorder(border, lineWidth: DS.hairline)
            }
            .tactilePress(isPressed: pressed)
            .animation(reduceMotion ? nil : DS.fast, value: pressed)
    }
}
