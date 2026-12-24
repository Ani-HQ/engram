import SwiftUI

struct AttentionRow: View {
    let headline: String
    let metadata: String
    var isCommand = false
    var actionable = true
    var brand: String? = nil

    var body: some View {
        HStack(alignment: .center, spacing: 12) {
            if let brand {
                BrandMark(name: brand, size: 34)
            }
            VStack(alignment: .leading, spacing: 4) {
                HStack(alignment: .firstTextBaseline, spacing: 7) {
                    if brand == nil {
                        Circle()
                            .fill(actionable ? Theme.accent : Theme.muted.opacity(0.6))
                            .frame(width: 7, height: 7)
                    }
                    Text(headline)
                        .font(isCommand ? .callout.monospaced().weight(.medium) : .callout.weight(.semibold))
                        .foregroundStyle(Theme.ink)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                }
                HStack(spacing: 6) {
                    if brand != nil {
                        Circle()
                            .fill(actionable ? Theme.accent : Theme.muted.opacity(0.6))
                            .frame(width: 6, height: 6)
                    }
                    Text(metadata)
                        .font(.caption)
                        .foregroundStyle(Theme.muted)
                        .lineLimit(1)
                    if !actionable {
                        Text("Read-only")
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(Theme.muted)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(Theme.sunken, in: Capsule())
                    }
                }
                .padding(.leading, brand == nil ? 14 : 0)
            }
            Spacer(minLength: 4)
            Glyph("chevron-right", size: 15).foregroundStyle(Theme.muted.opacity(0.7))
        }
        .frame(maxWidth: .infinity, minHeight: 54, alignment: .leading)
        .padding(.vertical, 6)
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

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                Picker("Filter", selection: $filter) {
                    Text("Actionable (\(model.actionableCount))").tag(InboxFilter.actionable)
                    Text("All (\(totalAllCount))").tag(InboxFilter.all)
                }
                .pickerStyle(.segmented)

                if let error = model.refreshError {
                    Notice(text: error, actionTitle: "Retry") { Task { await model.refresh() } }
                }

                if filteredGates.isEmpty && filteredRequests.isEmpty {
                    VStack(alignment: .leading, spacing: 6) {
                        Text(trimmedQuery.isEmpty ? "All caught up" : "No matching requests")
                            .font(.headline)
                        Text(trimmedQuery.isEmpty
                             ? (filter == .actionable ? "No live approvals or questions need a response right now." : "Nothing waiting in your inbox right now.")
                             : "Try a different command, agent, or project name.")
                            .font(.callout)
                            .foregroundStyle(Theme.muted)
                    }
                    .panel()
                } else {
                    LazyVStack(spacing: 0) {
                        ForEach(Array(filteredGates.enumerated()), id: \.element.id) { index, item in
                            if index > 0 { Divider().overlay(Theme.line) }
                            NavigationLink(value: Destination.session(item.session.id, item.session.epoch)) {
                                AttentionRow(
                                    headline: item.gate.parsedSummary.body,
                                    metadata: [item.session.displayTitle, item.gate.shortRepoName].compactMap { $0 }.joined(separator: " · "),
                                    isCommand: item.gate.bodyIsCode,
                                    actionable: true,
                                    brand: item.session.displayTitle
                                )
                            }
                            .buttonStyle(.plain)
                        }
                        ForEach(Array(filteredRequests.enumerated()), id: \.element.id) { index, request in
                            if index > 0 || !filteredGates.isEmpty { Divider().overlay(Theme.line) }
                            NavigationLink(value: Destination.request(request.id)) {
                                AttentionRow(
                                    headline: request.displayHeadline,
                                    metadata: request.metadataLine,
                                    isCommand: request.isCommandHeadline,
                                    actionable: request.canDecide,
                                    brand: request.product
                                )
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .panel(Theme.surface, padding: 14)
                }
            }
            .padding(20)
            .frame(maxWidth: 720, alignment: .leading)
            .frame(maxWidth: .infinity)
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

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                if let error = model.refreshError { Notice(text: error) }
                if let request = model.requests.first(where: { $0.id == id }) {
                    NativeReview(request: request)
                } else {
                    Text("This request is no longer in your inbox. Check its status in the agent.")
                }
            }
            .padding(16).frame(maxWidth: 720)
        }
        .background(Theme.paper)
        .navigationTitle("Review request").navigationBarTitleDisplayMode(.inline)
        .refreshable { await model.refresh() }
    }
}

struct NativeReview: View {
    let request: AttentionRequest
    @EnvironmentObject private var model: AppModel
    @State private var note = ""

    private var busy: Bool { model.resolving != nil || model.refreshing }
    private var uncertain: Bool { model.uncertain.contains(request.id) }
    private var status: String {
        switch request.status {
        case "decision_queued": "Decision queued. Waiting for the agent."
        case "decision_returned": "Decision returned to the agent."
        case "acknowledged": "The agent acknowledged the decision."
        case "response_window_ended": "The response window ended."
        default: request.status.replacingOccurrences(of: "_", with: " ").capitalized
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
        VStack(alignment: .leading, spacing: 16) {
            Text(headerMetadata)
                .font(.subheadline).foregroundStyle(Theme.muted)
            Text(request.title).font(.title3.bold())
            if let host = request.host { Text(host).font(Theme.mono).foregroundStyle(Theme.muted) }
            if request.summary != request.title { RichInlineText(request.summary) }
            if let reason = request.reason { Text(reason).foregroundStyle(Theme.muted) }
            if let cmd = request.commandPreview {
                Text(cmd).font(Theme.mono).textSelection(.enabled).panel(Theme.sunken)
                if !request.operationText.isEmpty {
                    DisclosureGroup("Operation details") {
                        Text(request.operationText).font(Theme.mono).textSelection(.enabled)
                            .padding(.top, 6)
                    }
                    .font(.caption).foregroundStyle(Theme.muted).tint(Theme.muted)
                }
            } else if !request.operationText.isEmpty {
                Text(request.operationText).font(Theme.mono).textSelection(.enabled).panel(Theme.sunken)
            }
            if let digest = request.operationDigest {
                DisclosureGroup("Operation digest") {
                    Text(digest).font(Theme.mono).textSelection(.enabled)
                        .padding(.top, 6)
                }
                .font(.caption).foregroundStyle(Theme.muted).tint(Theme.muted)
            }
            if uncertain || model.refreshError != nil {
                Button("Check status") { Task { await model.refresh() } }.disabled(busy)
            } else if model.resolving == request.id {
                InlineLoader("Sending decision…")
            } else if request.status != "pending" {
                Text(status).font(.headline)
            } else {
                if request.canDecide && request.kind == "permission" {
                    TextField("Optional instructions", text: $note, axis: .vertical)
                        .lineLimit(1...6).textFieldStyle(.roundedBorder)
                }
                ForEach(request.nativeOptions) { option in
                    Button {
                        submit(option.decision, option.id)
                    } label: {
                        VStack(alignment: .leading, spacing: 6) {
                            Text(option.label).font(.headline)
                                .foregroundStyle(option.tone == "danger" ? Theme.danger :
                                    option.tone == "primary" ? Theme.success : Theme.ink)
                            if let description = option.description {
                                Text(description).font(.subheadline).foregroundStyle(Theme.muted)
                            }
                            if !option.interactive { Text("Available in the agent").font(.caption) }
                        }
                        .multilineTextAlignment(.leading).frame(minHeight: 44)
                        .panel(option.tone == "primary" ? Theme.accent.opacity(0.08) : Theme.sunken, padding: 12)
                    }
                    .buttonStyle(.plain)
                    .disabled(!option.interactive || !request.canDecide || busy || note.utf16.count > 1000)
                }
                if !request.canDecide {
                    Notice(text: request.decisionUnavailableReason ?? "Read-only. Review this request in the agent.")
                } else if request.kind == "question" {
                    TextField("Write a custom answer", text: $note, axis: .vertical)
                        .lineLimit(1...6).textFieldStyle(.roundedBorder)
                    Button("Send reply") { submit("approve", "custom") }
                        .buttonStyle(PrimaryAction())
                        .disabled(busy || note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || note.utf16.count > 1000)
                } else if request.interactiveOptions.isEmpty {
                    HStack(spacing: 12) {
                        Button("Deny") { submit("deny") }
                            .buttonStyle(DestructiveAction())
                            .frame(maxWidth: 112)
                        Button("Approve once") { submit("approve") }.buttonStyle(PrimaryAction())
                    }
                    .disabled(busy || note.utf16.count > 1000)
                }
                if note.utf16.count > 1000 { Notice(text: "Keep your message within 1,000 characters.") }
            }
        }
        .panel()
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

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { time in
            VStack(alignment: .leading, spacing: 14) {
                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 8) {
                        Circle()
                            .fill(gate.kind == "Question" ? Theme.accent : Theme.warning)
                            .frame(width: 8, height: 8)
                        Text(gate.displayKindTitle)
                            .font(.headline)
                            .foregroundStyle(Theme.ink)
                        if let badge = gate.toolBadge {
                            Text(badge)
                                .font(.caption.monospaced().weight(.medium))
                                .foregroundStyle(Theme.muted)
                                .padding(.horizontal, 7)
                                .padding(.vertical, 3)
                                .background(Theme.sunken, in: Capsule())
                        }
                        Spacer(minLength: 4)
                        if !gate.submitted && time.date < gate.expiresAt {
                            Text(gate.expiresAt, style: .timer)
                                .font(.caption.monospacedDigit().weight(.medium))
                                .foregroundStyle(gate.expiresAt.timeIntervalSince(time.date) < 60 ? Theme.warning : Theme.muted)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                                .background(Theme.sunken, in: Capsule())
                        }
                    }
                    if let repoName = gate.shortRepoName {
                        HStack(spacing: 5) {
                            Glyph("terminal", size: 13)
                            Text(repoName)
                        }
                        .font(.caption.weight(.medium))
                        .foregroundStyle(Theme.muted)
                    }
                }

                if !gate.taint.isEmpty {
                    Notice(text: "Untrusted input · \(gate.taint)", icon: "triangle-alert")
                }

                if gate.bodyIsCode {
                    Text(gate.parsedSummary.body)
                        .font(Theme.mono)
                        .textSelection(.enabled)
                        .panel(Theme.sunken, padding: 14)
                } else {
                    RichInlineText(gate.parsedSummary.body)
                }

                if gate.submitted {
                    InlineLoader("Waiting for confirmation on your Mac…")
                } else if time.date >= gate.expiresAt {
                    Text("The response window ended.")
                        .font(.callout)
                        .foregroundStyle(Theme.muted)
                } else if relay.permits(.decide(gate, .deny), in: session) {
                    VStack(alignment: .leading, spacing: 12) {
                        if gate.kind == "Question" {
                            TextField("Write your reply…", text: $reply, axis: .vertical)
                                .lineLimit(1...5)
                                .padding(12)
                                .background(Theme.sunken, in: RoundedRectangle(cornerRadius: 12))
                        }
                        HStack(spacing: 12) {
                            Button("Deny") { submit(.deny) }
                                .buttonStyle(DestructiveAction())
                                .frame(maxWidth: 112)
                            if gate.kind == "Question" {
                                Button("Reply") { submit(.reply(reply)) }
                                    .buttonStyle(PrimaryAction())
                                    .disabled(reply.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                            } else {
                                Button("Approve once") { submit(.approve) }
                                    .buttonStyle(PrimaryAction())
                            }
                        }
                    }
                } else {
                    Text("Review this request on your Mac.")
                        .font(.callout)
                        .foregroundStyle(Theme.muted)
                }

                Divider().overlay(Theme.line)

                DisclosureGroup("Verification details") {
                    VStack(alignment: .leading, spacing: 8) {
                        if let repo = gate.repo, !repo.isEmpty {
                            VStack(alignment: .leading, spacing: 2) {
                                Text("Path").font(.caption2.weight(.semibold)).foregroundStyle(Theme.muted)
                                Text(repo).font(Theme.mono).foregroundStyle(Theme.ink).textSelection(.enabled)
                            }
                        }
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Operation digest").font(.caption2.weight(.semibold)).foregroundStyle(Theme.muted)
                            Text(Data(gate.digest).gatewayHex).font(Theme.mono).foregroundStyle(Theme.ink).textSelection(.enabled)
                        }
                    }
                    .padding(.top, 6)
                }
                .font(.caption)
                .foregroundStyle(Theme.muted)
                .tint(Theme.muted)
            }
            .panel()
        }
    }

    private func submit(_ choice: GateChoice) {
        Task { await model.send(.decide(gate, choice), to: session) }
    }
}
