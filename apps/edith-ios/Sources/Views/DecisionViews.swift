import SwiftUI
import UIKit

struct AttentionRow: View {
    let headline: String
    let metadata: String
    var metadataSegments: [String]? = nil
    var kindLabel: String? = nil
    var kindTone: StatusTone = .neutral
    var isCommand = false
    var actionable = true
    var isReadOnly = false
    var statusLabel: String? = nil
    var statusTone: StatusTone = .neutral
    var brand: String? = nil

    private var resolvedSegments: [String] {
        if let metadataSegments, !metadataSegments.isEmpty {
            return metadataSegments
        }
        return metadata.components(separatedBy: " · ")
    }

    var body: some View {
        HStack(alignment: .center, spacing: DS.s3) {
            BrandMark(
                name: brand,
                size: DS.markMD,
                fallbackGlyph: isCommand ? "terminal" : "inbox"
            )
            VStack(alignment: .leading, spacing: DS.s1) {
                if let kindLabel {
                    HStack(spacing: DS.s1) {
                        StatusDot(
                            color: actionable ? Theme.accent : kindTone.dotColor,
                            size: 6
                        )
                        Text(kindLabel)
                            .font(Theme.micro)
                            .foregroundStyle(actionable ? Theme.accent : kindTone.foreground)
                    }
                }

                if isCommand {
                    Text(headline)
                        .font(Theme.mono.weight(.medium))
                        .foregroundStyle(Theme.ink)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                } else {
                    Text(MarkdownBlockParser.previewAttributed(headline, font: Theme.rowTitle, color: Theme.ink))
                        .font(Theme.rowTitle)
                        .foregroundStyle(Theme.ink)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                }

                HStack(alignment: .center, spacing: DS.s2) {
                    if kindLabel == nil {
                        StatusDot(
                            color: actionable ? Theme.accent : statusTone.dotColor.opacity(0.75),
                            size: 6
                        )
                    }
                    MetadataFlow(segments: resolvedSegments, font: Theme.meta, color: Theme.muted)
                    if let statusLabel {
                        StatusPill(label: statusLabel, tone: statusTone, dot: false, compact: true)
                    }
                }
            }
            Spacer(minLength: DS.s1)
            HStack(spacing: DS.s2) {
                if statusLabel == nil && (isReadOnly || !actionable) {
                    Glyph("eye", size: 13)
                        .foregroundStyle(Theme.muted)
                        .accessibilityLabel("View only")
                }
                Glyph("chevron-right", size: DS.iconSM)
                    .foregroundStyle(Theme.muted)
            }
        }
        .frame(maxWidth: .infinity, minHeight: 56, alignment: .leading)
        .padding(.vertical, DS.s2)
        .contentShape(Rectangle())
    }
}

private struct ConditionalSearchable: ViewModifier {
    let isEnabled: Bool
    @Binding var text: String
    let prompt: String

    func body(content: Content) -> some View {
        if isEnabled {
            content
                .searchable(text: $text, prompt: prompt)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
        } else {
            content
        }
    }
}

struct AttentionInboxView: View {
    @EnvironmentObject private var model: AppModel
    @EnvironmentObject private var relay: EdithRelaySession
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

    private var liveGates: [LiveGateItem] {
        relay.sessions.flatMap { session in
            session.gates
                .filter { relay.permits(.decide($0, .approve), in: session) }
                .map { LiveGateItem(session: session, gate: $0) }
        }
    }

    private var filteredGates: [LiveGateItem] {
        liveGates.filter { matches($0.gate.summary, $0.session.displayTitle, $0.session.id, $0.gate.repo) }
    }

    private var filteredRequests: [AttentionRequest] {
        let source: [AttentionRequest] = filter == .actionable
            ? model.actionableRequests
            : model.allInboxRequests
        return source.filter {
            matches($0.displayHeadline, $0.title, $0.summary, $0.commandPreview, $0.productDisplayName, $0.product, $0.project, $0.kindBadgeLabel)
        }
    }

    private var actionableCount: Int {
        liveGates.count + model.actionableRequests.count
    }

    private var totalAllCount: Int {
        liveGates.count + model.allInboxRequests.count
    }

    private var rowDividerInset: CGFloat {
        DS.s4 + DS.markMD + DS.s3
    }

    private func rowStatus(for request: AttentionRequest) -> (label: String?, tone: StatusTone) {
        switch request.status {
        case "decision_queued": ("Queued", .accent)
        case "decision_returned": ("Returned", .success)
        case "acknowledged": ("Acknowledged", .success)
        default: request.canDecide ? (nil, .accent) : (nil, .neutral)
        }
    }

    private func kindTone(for request: AttentionRequest) -> StatusTone {
        switch request.kind.lowercased() {
        case "failed": .danger
        case "blocked": .warning
        case "question": .accent
        default: .neutral
        }
    }

    var body: some View {
        let suffix = model.moreRequests ? "+" : ""
        let partialNotice: String? = {
            if model.moreRequests && model.moreReported {
                return "Showing latest 200 requests. Older open tasks were not checked."
            } else if model.moreRequests {
                return "Showing latest 200 requests. Older requests may not be listed."
            } else if model.moreReported {
                return "Older open tasks were not checked."
            }
            return nil
        }()
        ScrollView {
            VStack(alignment: .leading, spacing: DS.s4) {
                EdithSegmented(
                    selection: $filter,
                    options: [
                        EdithSegmentedOption(value: .actionable, label: "Needs action (\(actionableCount)\(suffix))"),
                        EdithSegmentedOption(value: .all, label: "All (\(totalAllCount)\(suffix))")
                    ]
                )

                if let partialNotice {
                    Notice(
                        text: partialNotice,
                        icon: "circle-alert",
                        tone: .warning
                    )
                }

                if let error = model.refreshError {
                    Notice(
                        text: friendlyUserCopy(error),
                        icon: "circle-alert",
                        tone: model.refreshErrorTone,
                        actionTitle: "Retry",
                        isActionLoading: model.refreshing
                    ) {
                        Task { await model.refresh() }
                    }
                }

                if filteredGates.isEmpty && filteredRequests.isEmpty {
                    if !model.hasLoadedRequests && model.refreshError == nil {
                        SurfaceCard(padding: DS.s5) {
                            InlineLoader("Checking for updates…", centered: true)
                        }
                    } else if model.hasLoadedRequests && model.refreshError == nil {
                        if !trimmedQuery.isEmpty {
                            EmptyStateCard(
                                glyph: "terminal",
                                title: "No matching updates",
                                message: "Try another agent, project, or keyword.",
                                actionTitle: "Clear search",
                                action: { query = "" },
                                centered: true
                            )
                        } else if filter == .actionable && totalAllCount > 0 {
                            let allReadOnly = model.awaitingConfirmationRequests.isEmpty
                            let itemWord = totalAllCount == 1 ? "item" : "items"
                            EmptyStateCard(
                                glyph: "inbox",
                                title: "Nothing needs action",
                                message: allReadOnly
                                    ? "\(totalAllCount) view-only \(itemWord) in All"
                                    : "\(totalAllCount) \(itemWord) in All",
                                actionTitle: "View All",
                                action: { filter = .all },
                                centered: true
                            )
                        } else if model.isPartialInbox {
                            EmptyStateCard(
                                glyph: "inbox",
                                title: model.moreRequests ? "Nothing on this page" : "No updates listed",
                                message: "Pull down to check again.",
                                actionTitle: "Refresh",
                                action: { Task { await model.refresh() } },
                                centered: true
                            )
                        } else {
                            EmptyStateCard(
                                glyph: "inbox",
                                title: "All caught up",
                                message: filter == .actionable
                                    ? "Nothing needs your response right now."
                                    : "No recent updates.",
                                centered: true
                            )
                        }
                    }
                } else {
                    GroupedListCard {
                        ForEach(Array(filteredGates.enumerated()), id: \.element.id) { index, item in
                            if index > 0 {
                                InsetDivider(inset: rowDividerInset)
                            }
                            let segments = [item.session.displayTitle, item.gate.shortRepoName].compactMap { $0 }
                            NavigationLink(value: Destination.session(item.session.id, item.session.epoch)) {
                                AttentionRow(
                                    headline: item.gate.displayHeadline,
                                    metadata: segments.joined(separator: " · "),
                                    metadataSegments: segments,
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
                            let badge = rowStatus(for: request)
                            let segments = request.rowMetadataSegments()
                            NavigationLink(value: Destination.request(request.id)) {
                                AttentionRow(
                                    headline: request.displayHeadline,
                                    metadata: request.metadataLine,
                                    metadataSegments: segments,
                                    kindLabel: request.kindBadgeLabel,
                                    kindTone: kindTone(for: request),
                                    isCommand: request.isCommandHeadline,
                                    actionable: request.canDecide,
                                    isReadOnly: !request.canDecide && request.status == "pending",
                                    statusLabel: badge.label,
                                    statusTone: badge.tone,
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
        .navigationTitle("Activity")
        .navigationBarTitleDisplayMode(.inline)
        .modifier(ConditionalSearchable(
            isEnabled: !filteredGates.isEmpty || !filteredRequests.isEmpty || !trimmedQuery.isEmpty,
            text: $query,
            prompt: "Search agents, projects, or updates"
        ))
        .refreshable { await model.refresh() }
    }
}

struct AttentionDetailView: View {
    let id: String
    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss
    @State private var lookupState: LookupState = .idle
    @State private var lookupError: String?

    private enum LookupState: Equatable {
        case idle, loading, notFound
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: DS.s4) {
                if let error = lookupError ?? model.refreshError {
                    Notice(
                        text: friendlyUserCopy(error),
                        icon: "circle-alert",
                        tone: lookupError != nil ? .danger : model.refreshErrorTone,
                        actionTitle: "Retry",
                        isActionLoading: model.refreshing || lookupState == .loading
                    ) {
                        Task { await loadDetail() }
                    }
                }
                if let request = model.requests.first(where: { $0.id == id }) {
                    NativeReview(request: request)
                } else if lookupState == .loading || (!model.hasLoadedRequests && model.refreshError == nil) {
                    SurfaceCard(padding: DS.s5) {
                        InlineLoader("Checking request…", centered: true)
                    }
                } else if lookupError == nil && model.refreshError == nil {
                    EmptyStateCard(
                        glyph: "inbox",
                        title: "Request no longer available",
                        message: model.isPartialInbox && lookupState != .notFound
                            ? "It isn’t on this page. Refresh to check again."
                            : "Check its status in the agent.",
                        actionTitle: model.isPartialInbox && lookupState != .notFound ? "Refresh" : "Go back",
                        action: {
                            if model.isPartialInbox && lookupState != .notFound {
                                Task { await loadDetail() }
                            } else {
                                dismiss()
                            }
                        },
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
        .refreshable { await loadDetail() }
        .task(id: "\(id):\(model.hasLoadedRequests)") {
            if model.requests.first(where: { $0.id == id }) == nil,
               model.hasLoadedRequests, model.isPartialInbox, lookupState == .idle {
                await fetchByID()
            }
        }
    }

    private func loadDetail() async {
        lookupState = .loading
        lookupError = nil
        await model.refresh()
        if (model.requests.first(where: { $0.id == id }) == nil || model.uncertain.contains(id)) && model.refreshError == nil {
            await fetchByID()
        } else {
            lookupState = .idle
        }
    }

    private func fetchByID() async {
        lookupState = .loading
        lookupError = nil
        let result = await model.fetchRequest(id: id)
        if let error = result.error {
            lookupError = error
            lookupState = .idle
        } else if result.request != nil {
            lookupState = .idle
        } else {
            lookupState = .notFound
        }
    }
}

struct NativeReview: View {
    let request: AttentionRequest
    @EnvironmentObject private var model: AppModel
    @State private var note = ""
    @State private var activeSubmissionKey: String?
    @FocusState private var noteFocused: Bool

    private var resolvingAny: Bool { model.resolving != nil || activeSubmissionKey != nil }
    private var isResolvingThis: Bool { model.resolving == request.id || activeSubmissionKey != nil }
    private var uncertain: Bool { model.uncertain.contains(request.id) }
    private var isPendingActionable: Bool { request.status == "pending" && request.canDecide }
    private var statusDisplay: (text: String, tone: StatusTone, pulsing: Bool) {
        switch request.status {
        case "decision_queued":
            ("Queued for the agent", .accent, false)
        case "decision_returned":
            ("Returned to the agent", .success, false)
        case "acknowledged":
            ("Acknowledged by the agent", .success, false)
        case "response_window_ended":
            ("Response window ended", .neutral, false)
        default:
            (request.status.replacingOccurrences(of: "_", with: " ").capitalized, .neutral, false)
        }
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
                        if request.isCommandHeadline {
                            Text(request.title)
                                .font(Theme.sectionTitle)
                                .foregroundStyle(Theme.ink)
                                .fixedSize(horizontal: false, vertical: true)
                        } else {
                            Text(MarkdownBlockParser.previewAttributed(request.title, font: Theme.sectionTitle, color: Theme.ink))
                                .font(Theme.sectionTitle)
                                .foregroundStyle(Theme.ink)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        MetadataFlow(
                            segments: request.detailMetadataSegments(),
                            font: Theme.meta,
                            color: Theme.muted
                        )
                        if let host = request.host, !host.isEmpty {
                            Text(HostCatalog.friendlyHostName(host))
                                .font(Theme.monoSmall)
                                .foregroundStyle(Theme.ink3)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    Spacer(minLength: 0)
                }

                if request.summary != request.title {
                    RichMarkdownView(request.summary, compact: false)
                }

                if let reason = request.reason, !reason.isEmpty {
                    RichMarkdownView(reason, compact: true, allowDiff: false, structuredKv: false)
                }

                if let cmd = request.commandPreview {
                    CodeBlock(
                        text: cmd,
                        label: "command preview",
                        copyText: request.operationText.isEmpty ? nil : request.operationText,
                        copyTitle: "Copy operation",
                        copyAccessibilityLabel: "Copy verbatim operation details",
                        inset: true,
                        wrap: true
                    )
                    if !request.operationText.isEmpty {
                        DisclosureGroup {
                            CodeBlock(
                                text: request.operationText,
                                label: "operation",
                                copyText: request.operationText,
                                inset: true,
                                wrap: true
                            )
                            .padding(.top, DS.s2)
                        } label: {
                            Text("Operation details")
                                .font(Theme.meta)
                                .foregroundStyle(Theme.muted)
                                .frame(maxWidth: .infinity, minHeight: DS.minTap, alignment: .leading)
                                .contentShape(Rectangle())
                        }
                        .tint(Theme.muted)
                    }
                } else if !request.operationText.isEmpty {
                    CodeBlock(
                        text: request.operationText,
                        label: "operation",
                        copyText: request.operationText,
                        inset: true,
                        wrap: true
                    )
                }

                if let digest = request.operationDigest {
                    DisclosureGroup {
                        KeyValueRow(label: "SHA-256", value: digest, monospaced: true)
                            .padding(.top, DS.s2)
                    } label: {
                        Text("Operation digest")
                            .font(Theme.meta)
                            .foregroundStyle(Theme.muted)
                            .frame(maxWidth: .infinity, minHeight: DS.minTap, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    .tint(Theme.muted)
                }

                InsetDivider()

                if request.status != "pending" {
                    let info = statusDisplay
                    StatusPill(label: info.text, tone: info.tone, dot: true, pulsing: info.pulsing)
                } else if !request.canDecide {
                    VStack(alignment: .leading, spacing: DS.s2) {
                        StatusPill(label: "View only", tone: .neutral, icon: "eye", dot: false, compact: true)
                        Text(request.displayUnavailableReason)
                            .font(Theme.secondary)
                            .foregroundStyle(Theme.muted)
                            .fixedSize(horizontal: false, vertical: true)

                        HStack(spacing: DS.s2) {
                            CopyChip(
                                text: request.reportCopyText,
                                title: "Copy",
                                glyph: "copy",
                                alignment: .leading,
                                accessibilityLabel: "Copy request details"
                            )
                            if let taskURL = request.webTaskURL(baseURL: model.gateway?.baseURL ?? GatewayClient.defaultBaseURL) {
                                Link(destination: taskURL) {
                                    HStack(spacing: 4) {
                                        Glyph("external-link", size: 12)
                                            .foregroundStyle(Theme.accent)
                                        Text("Open on Web")
                                            .font(Theme.micro)
                                            .foregroundStyle(Theme.accent)
                                    }
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 5)
                                    .background(Theme.accentTint, in: RoundedRectangle(cornerRadius: DS.rChip, style: .continuous))
                                    .overlay {
                                        RoundedRectangle(cornerRadius: DS.rChip, style: .continuous)
                                            .strokeBorder(Theme.accent.opacity(0.28), lineWidth: DS.hairline)
                                    }
                                    .frame(minHeight: DS.minTap, alignment: .leading)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                }

                if uncertain || model.refreshError != nil {
                    Button("Check status") {
                        Task {
                            await model.refresh()
                            if model.uncertain.contains(request.id) && model.refreshError == nil {
                                _ = await model.fetchRequest(id: request.id)
                            }
                        }
                    }
                        .buttonStyle(SecondaryAction())
                        .disabled(resolvingAny)
                } else if request.status == "pending" && request.canDecide {
                    if request.kind == "permission" {
                        RecessedTextInput(
                            placeholder: "Add a note (optional)",
                            text: $note,
                            focused: $noteFocused,
                            lineLimit: 1...6
                        )
                        .disabled(resolvingAny)
                    }

                    if !request.nativeOptions.isEmpty {
                        VStack(spacing: DS.s2) {
                            ForEach(request.nativeOptions) { option in
                                optionCard(option)
                            }
                        }
                    }

                    if request.kind == "question" {
                        RecessedTextInput(
                            placeholder: "Write a custom answer",
                            text: $note,
                            focused: $noteFocused,
                            lineLimit: 1...6
                        )
                        .disabled(resolvingAny)
                        let sendingReply = isResolvingThis && activeSubmissionKey == "custom"
                        Button { submit("approve", "custom") } label: {
                            LoadingLabel(title: "Send reply", loadingTitle: "Sending…", isLoading: sendingReply)
                        }
                        .buttonStyle(PrimaryAction(isLoading: sendingReply))
                        .disabled(resolvingAny || note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || note.utf16.count > 1000)
                        .accessibilityValue(sendingReply ? "Submitting…" : "")
                    } else if request.interactiveOptions.isEmpty {
                        let loadingSide: ApprovalActionPair.LoadingSide? = isResolvingThis
                            ? (activeSubmissionKey == "deny" ? .deny : .approve)
                            : nil
                        ApprovalActionPair(
                            denyTitle: "Deny",
                            approveTitle: "Approve once",
                            approveDisabled: note.utf16.count > 1000,
                            loadingSide: loadingSide,
                            onDeny: { submit("deny") },
                            onApprove: { submit("approve") }
                        )
                        .disabled(resolvingAny || note.utf16.count > 1000)
                    }

                    if note.utf16.count > 1000 {
                        Text("\(note.utf16.count)/1,000 characters")
                            .font(Theme.meta.monospacedDigit())
                            .foregroundStyle(Theme.danger)
                    }
                } else if request.status == "pending" && !request.nativeOptions.isEmpty {
                    VStack(spacing: DS.s2) {
                        ForEach(request.nativeOptions) { option in
                            optionCard(option)
                        }
                    }
                }
            }
        }
        .onChange(of: model.resolving) { old, current in
            if old != nil && current == nil { activeSubmissionKey = nil }
        }
    }

    private func optionCard(_ option: NativeOption) -> some View {
        let tone: StatusTone = option.tone == "danger" ? .danger : option.tone == "primary" ? .accent : .neutral
        let isOptionLoading = isResolvingThis && activeSubmissionKey == option.id
        let isDisabled = !option.interactive || !request.canDecide || resolvingAny || note.utf16.count > 1000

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
                if isOptionLoading {
                    EdithPixelLoader(variant: .dots, size: .sm, tint: tone == .danger ? Theme.danger : Theme.accent)
                        .accessibilityHidden(false)
                        .accessibilityLabel("Sending selection")
                } else if option.interactive {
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
        .accessibilityValue(isOptionLoading ? "Submitting…" : "")
    }

    private func submit(_ choice: String, _ option: String? = nil) {
        guard !resolvingAny, activeSubmissionKey == nil else { return }
        activeSubmissionKey = option ?? choice
        let input = request.kind == "question" && option != "custom" ? nil : note
        Task {
            defer { activeSubmissionKey = nil }
            await model.resolve(request, choice: choice, option: option, note: input)
        }
    }
}

struct GateReview: View {
    enum SendState: Equatable {
        case idle
        case sending
        case sent
        case unconfirmed(String)
        case failed(String)
    }

    let session: LiveSession
    let gate: SessionGate
    @EnvironmentObject private var model: AppModel
    @EnvironmentObject private var relay: EdithRelaySession
    @State private var reply = ""
    @State private var sendState: SendState
    @State private var sendingChoice: ApprovalActionPair.LoadingSide = .approve
    @State private var checkingHost = false
    @State private var checkHostMessage: String?
    @State private var checkHostIsError = false
    @FocusState private var replyFocused: Bool

    init(session: LiveSession, gate: SessionGate, initialSendState: SendState = .idle) {
        self.session = session
        self.gate = gate
        _sendState = State(initialValue: initialSendState)
    }

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { time in
            let expired = time.date >= gate.expiresAt
            let gateKey = EdithRelaySession.gateKey(session: session, gate: gate)
            let isSending = sendState == .sending || relay.sendingGateKeys.contains(gateKey)
            let isUnconfirmed: Bool = {
                if case .unconfirmed = sendState { return true }
                return relay.unconfirmedGateKeys.contains(gateKey)
            }()
            let isFailed: Bool = {
                if case .failed = sendState { return true }
                return false
            }()
            let isSent = (sendState == .sent || gate.submitted) && !isSending && !isUnconfirmed && !isFailed
            let pending = !expired && !isSending && !isUnconfirmed && !isFailed && !isSent
            let urgent = pending && gate.expiresAt.timeIntervalSince(time.date) < 60

            let drawerText: String? = {
                if expired { return "Expired · Nobody answered in time" }
                if isSent { return "Decision sent" }
                if pending {
                    if let repoName = gate.shortRepoName {
                        return "Pending review · \(repoName)"
                    }
                    return "Pending review"
                }
                return nil
            }()
            let drawerColor: Color = expired ? Theme.muted : isSent ? Theme.success : Theme.warning
            let drawerBg: Color = expired ? Theme.sunken : isSent ? Theme.successTint : Theme.warningTint

            VStack(spacing: 0) {
                if let drawerText {
                    HStack(spacing: DS.s2) {
                        StatusDot(color: drawerColor, size: 6, pulsing: pending)
                        Text(drawerText)
                            .font(Theme.micro.weight(.medium))
                            .foregroundStyle(drawerColor)
                            .lineLimit(1)
                        Spacer(minLength: DS.s1)
                        if pending {
                            timerChip(urgent: urgent)
                        }
                    }
                    .padding(.horizontal, DS.s4)
                    .padding(.top, DS.s2 + 1)
                    .padding(.bottom, DS.s2 + 8)
                    .background(
                        drawerBg,
                        in: UnevenRoundedRectangle(
                            topLeadingRadius: DS.rPanel,
                            bottomLeadingRadius: 0,
                            bottomTrailingRadius: 0,
                            topTrailingRadius: DS.rPanel,
                            style: .continuous
                        )
                    )
                    .padding(.bottom, -10)
                }

                SurfaceCard(
                    background: Theme.surface,
                    borderColor: Theme.line,
                    borderWidth: DS.hairline,
                    cornerRadius: DS.rPanel,
                    padding: DS.s4
                ) {
                    VStack(alignment: .leading, spacing: DS.s3) {
                        ViewThatFits(in: .horizontal) {
                            HStack(spacing: DS.s2) {
                                Text(gate.displayKindTitle)
                                    .font(Theme.cardTitle)
                                    .foregroundStyle(Theme.ink)
                                    .fixedSize(horizontal: true, vertical: false)
                                if let badge = gate.toolBadge {
                                    toolBadgeChip(badge)
                                }
                                Spacer(minLength: DS.s1)
                            }
                            VStack(alignment: .leading, spacing: DS.s1) {
                                Text(gate.displayKindTitle)
                                    .font(Theme.cardTitle)
                                    .foregroundStyle(Theme.ink)
                                    .fixedSize(horizontal: false, vertical: true)
                                if let badge = gate.toolBadge {
                                    toolBadgeChip(badge)
                                }
                            }
                        }

                        if drawerText == nil {
                            statusTimeline(expired: expired, sendState: sendState, submitted: gate.submitted)
                        }

                    if !gate.taint.isEmpty {
                        Notice(
                            text: "Untrusted input · \(gate.taint)",
                            icon: "triangle-alert",
                            tone: .warning
                        )
                    }

                    if gate.bodyIsCode {
                        CodeBlock(
                            text: gate.parsedSummary.body,
                            label: gate.toolBadge,
                            copyText: gate.parsedSummary.body,
                            inset: true,
                            wrap: true
                        )
                    } else {
                        RichMarkdownView(gate.parsedSummary.body, compact: false)
                    }

                    if expired {
                        if case .unconfirmed(let message) = sendState {
                            Notice(text: message, icon: "triangle-alert", tone: .warning)
                        } else if case .failed(let message) = sendState {
                            Notice(text: message, icon: "circle-alert", tone: .danger)
                        }
                    } else if isUnconfirmed {
                        let message: String = {
                            if case .unconfirmed(let text) = sendState { return text }
                            return "Delivery unconfirmed. Check the session on your Mac before responding again."
                        }()
                        Notice(
                            text: message,
                            icon: "triangle-alert",
                            tone: .warning,
                            actionTitle: checkingHost ? "Checking…" : "Check connection"
                        ) {
                            checkHost()
                        }
                        if let checkHostMessage {
                            Notice(
                                text: checkHostMessage,
                                icon: checkHostIsError ? "circle-alert" : "info",
                                tone: checkHostIsError ? .danger : .neutral
                            )
                        }
                    } else if case .failed(let message) = sendState {
                        if relay.permits(.decide(gate, .deny), in: session) {
                            Notice(
                                text: message,
                                icon: "circle-alert",
                                tone: .danger,
                                actionTitle: "Try again"
                            ) {
                                sendState = .idle
                                checkHostMessage = nil
                                checkHostIsError = false
                            }
                        } else {
                            Notice(
                                text: message,
                                icon: "circle-alert",
                                tone: .danger,
                                actionTitle: checkingHost ? "Checking…" : "Check connection"
                            ) {
                                checkHost()
                            }
                            if let checkHostMessage {
                                Notice(
                                    text: checkHostMessage,
                                    icon: checkHostIsError ? "circle-alert" : "info",
                                    tone: checkHostIsError ? .danger : .neutral
                                )
                            }
                        }
                    } else if isSent {
                        EmptyView()
                    } else if isSending || relay.permits(.decide(gate, .deny), in: session) {
                        VStack(alignment: .leading, spacing: DS.s3) {
                            if gate.kind == "Question" {
                                RecessedTextInput(
                                    placeholder: "Write your reply…",
                                    text: $reply,
                                    focused: $replyFocused,
                                    lineLimit: 1...5
                                )
                                .disabled(isSending)
                            }
                            ApprovalActionPair(
                                denyTitle: "Deny",
                                approveTitle: gate.kind == "Question" ? "Reply" : "Approve once",
                                approveDisabled: gate.kind == "Question" && reply.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                                loadingSide: isSending ? sendingChoice : nil,
                                onDeny: { submit(.deny, side: .deny) },
                                onApprove: {
                                    if gate.kind == "Question" {
                                        submit(.reply(reply), side: .approve)
                                    } else {
                                        submit(.approve, side: .approve)
                                    }
                                }
                            )
                            .disabled(isSending)
                        }
                    } else {
                        HStack(spacing: DS.s2) {
                            Glyph("lock", size: DS.iconSM)
                                .foregroundStyle(Theme.muted)
                            Text("Review on your Mac.")
                                .font(Theme.secondary)
                                .foregroundStyle(Theme.muted)
                        }
                    }

                    InsetDivider()

                    DisclosureGroup {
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
                    } label: {
                        Text("Verification details")
                            .font(Theme.meta)
                            .foregroundStyle(Theme.muted)
                            .frame(maxWidth: .infinity, minHeight: DS.minTap, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    .tint(Theme.muted)
                }
            }
            }
        }
    }

    private func toolBadgeChip(_ badge: String) -> some View {
        Text(badge)
            .font(Theme.monoSmall.weight(.medium))
            .foregroundStyle(Theme.muted)
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .background(Theme.sunken, in: Capsule())
            .fixedSize()
    }

    private func timerChip(urgent: Bool) -> some View {
        Text(gate.expiresAt, style: .timer)
            .font(Theme.micro.monospacedDigit())
            .foregroundStyle(urgent ? Theme.warning : Theme.muted)
            .fixedSize()
    }

    private func statusTimeline(expired: Bool, sendState: SendState, submitted: Bool) -> some View {
        let currentLabel: String
        let currentColor: Color
        let activeLoading: Bool
        if expired {
            currentLabel = "Response window ended"
            currentColor = Theme.muted
            activeLoading = false
        } else if sendState == .sending {
            currentLabel = "Sending decision…"
            currentColor = Theme.accent
            activeLoading = true
        } else if case .unconfirmed = sendState {
            currentLabel = "Delivery unconfirmed"
            currentColor = Theme.warning
            activeLoading = false
        } else if case .failed = sendState {
            currentLabel = "Send failed"
            currentColor = Theme.danger
            activeLoading = false
        } else if sendState == .sent || submitted {
            currentLabel = "Waiting for your Mac…"
            currentColor = Theme.accent
            activeLoading = true
        } else {
            currentLabel = "Pending review"
            currentColor = Theme.warning
            activeLoading = false
        }

        return VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: DS.s2) {
                Group {
                    if activeLoading {
                        EdithPixelLoader(variant: .dots, size: .sm, tint: currentColor)
                    } else {
                        StatusDot(color: currentColor, size: 7, pulsing: false)
                    }
                }
                .frame(width: 14, alignment: .center)
                Text(currentLabel)
                    .font(Theme.micro)
                    .foregroundStyle(currentColor)
            }
            Rectangle()
                .fill(Theme.line)
                .frame(width: 1.5, height: 10)
                .padding(.leading, 6.25)
                .accessibilityHidden(true)
            HStack(spacing: DS.s2) {
                Circle()
                    .fill(Theme.muted.opacity(0.55))
                    .frame(width: 6, height: 6)
                    .frame(width: 14, alignment: .center)
                Text("Requested by \(session.displayTitle)")
                    .font(Theme.micro)
                    .foregroundStyle(Theme.muted)
                    .lineLimit(1)
            }
        }
        .accessibilityElement(children: .combine)
    }

    private func checkHost() {
        guard !checkingHost else { return }
        checkingHost = true
        checkHostMessage = nil
        checkHostIsError = false
        Task {
            defer { checkingHost = false }
            do {
                try await relay.refreshHostCatalog()
                checkHostMessage = "Checked connection. Confirm status on your Mac if this request stays open."
            } catch {
                checkHostIsError = true
                checkHostMessage = "Couldn’t reach your Mac to refresh status. Check the agent on your Mac."
            }
        }
    }

    private func submit(_ choice: GateChoice, side: ApprovalActionPair.LoadingSide) {
        sendingChoice = side
        sendState = .sending
        checkHostMessage = nil
        checkHostIsError = false
        let gateKey = EdithRelaySession.gateKey(session: session, gate: gate)
        Task {
            let ok = await model.send(.decide(gate, choice), to: session)
            if ok {
                sendState = .sent
            } else if relay.unconfirmedGateKeys.contains(gateKey) {
                sendState = .unconfirmed("Delivery unconfirmed. Check the session on your Mac before responding again.")
            } else {
                sendState = .failed("Couldn’t send decision. Check your reply and try again.")
            }
        }
    }
}

// MARK: - Shared Review Helpers

struct ApprovalActionPair: View {
    enum LoadingSide {
        case deny
        case approve
    }

    let denyTitle: String
    let approveTitle: String
    let approveDisabled: Bool
    var loadingSide: LoadingSide? = nil
    let onDeny: () -> Void
    let onApprove: () -> Void

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    private var denyLoading: Bool { loadingSide == .deny }
    private var approveLoading: Bool { loadingSide == .approve }

    var body: some View {
        if dynamicTypeSize.isAccessibilitySize {
            stacked
        } else {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: DS.s3) {
                    denyButton
                        .frame(minWidth: 108, maxWidth: 132)
                    approveButton
                }
                stacked
            }
        }
    }

    private var denyButton: some View {
        Button(action: onDeny) {
            LoadingLabel(title: denyTitle, loadingTitle: "Sending…", isLoading: denyLoading, tint: Theme.danger)
                .font(Theme.rowTitle)
                .frame(maxWidth: .infinity, minHeight: DS.minTap)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .foregroundStyle(Theme.danger)
        .disabled(loadingSide != nil)
        .accessibilityValue(denyLoading ? "Submitting…" : "")
    }

    private var approveButton: some View {
        Button(action: onApprove) {
            LoadingLabel(title: approveTitle, loadingTitle: "Sending…", isLoading: approveLoading, tint: Theme.accentInk)
                .font(Theme.rowTitle)
                .frame(maxWidth: .infinity, minHeight: DS.minTap)
                .foregroundStyle(Theme.accentInk)
                .background(Theme.accent.opacity(approveDisabled ? 0.45 : 1), in: Capsule())
        }
        .buttonStyle(.plain)
        .disabled(approveDisabled || loadingSide != nil)
        .accessibilityValue(approveLoading ? "Submitting…" : "")
    }

    private var stacked: some View {
        VStack(spacing: DS.s2) {
            approveButton
            denyButton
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
        let pressedFill: Color = tone == .accent ? Theme.accent.opacity(0.10) : tone == .danger ? Theme.danger.opacity(0.18) : Theme.pressBg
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
