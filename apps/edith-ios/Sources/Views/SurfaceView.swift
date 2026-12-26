import SwiftUI
import UIKit

extension SurfaceTone {
    var statusTone: StatusTone {
        switch self {
        case .neutral: .neutral
        case .accent: .accent
        case .warning: .warning
        case .danger: .danger
        case .success: .success
        }
    }

    var glyph: String {
        switch self {
        case .neutral: "info"
        case .accent: "info"
        case .warning: "triangle-alert"
        case .danger: "circle-alert"
        case .success: "circle-check"
        }
    }
}

extension SurfaceKind {
    var displayTitle: String {
        switch self {
        case .summary: "Summary"
        case .diffReview: "Diff review"
        case .decision: "Decision"
        case .progress: "Progress"
        case .comparison: "Comparison"
        case .custom: "Surface"
        }
    }

    var glyph: String {
        switch self {
        case .summary: "file-text"
        case .diffReview: "file-text"
        case .decision: "inbox"
        case .progress: "terminal"
        case .comparison: "settings-2"
        case .custom: "info"
        }
    }

    var headerTone: StatusTone {
        switch self {
        case .decision: .warning
        case .progress: .accent
        case .diffReview: .accent
        case .summary, .comparison, .custom: .neutral
        }
    }
}

/// Renders a declarative ephemeral visual surface (`MessageBody::Surface`, tag 10).
/// Strictly uses Edith's design system tokens and local Lucide `Glyph` assets.
struct SurfaceView: View {
    let doc: SurfaceDoc
    let canInteract: Bool
    var onAction: ((_ action: SurfaceAction, _ selectedIDs: [String], _ note: String?) async -> Bool)? = nil

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @State private var selectedChoiceIDs: [String: Set<String>]
    @State private var checkedIDs: [String: Set<String>]
    @State private var syncedRevision: UInt64
    @State private var sendingActionID: String?
    @State private var pendingConfirmAction: SurfaceAction?
    @State private var actionError: String?

    init(
        doc: SurfaceDoc,
        canInteract: Bool = true,
        initialChoices: [String: Set<String>] = [:],
        initialChecked: [String: Set<String>]? = nil,
        onAction: ((_ action: SurfaceAction, _ selectedIDs: [String], _ note: String?) async -> Bool)? = nil
    ) {
        self.doc = doc
        self.canInteract = canInteract
        self.onAction = onAction
        _selectedChoiceIDs = State(initialValue: initialChoices)
        _checkedIDs = State(initialValue: initialChecked ?? doc.initialChecklistSelections())
        _syncedRevision = State(initialValue: doc.rev)
    }

    private var hasActions: Bool { !doc.actions.isEmpty }
    private var showReadOnlyBadge: Bool { !canInteract && hasActions }
    private var actionsEnabled: Bool { canInteract && sendingActionID == nil && onAction != nil }
    private var totalSelectedCount: Int {
        doc.collectSelectedIDs(choices: selectedChoiceIDs, checked: checkedIDs).count
    }
    private var atSelectionLimit: Bool { totalSelectedCount >= SurfaceBounds.maxSelectedIDs }

    var body: some View {
        SurfaceCard(
            background: Theme.surface,
            borderColor: doc.kind == .decision ? Theme.warning.opacity(0.32) : Theme.line,
            borderWidth: DS.hairline,
            cornerRadius: DS.rPanel,
            padding: DS.s4
        ) {
            VStack(alignment: .leading, spacing: DS.s3) {
                header

                if !doc.blocks.isEmpty {
                    VStack(alignment: .leading, spacing: DS.s3) {
                        ForEach(Array(doc.blocks.enumerated()), id: \.offset) { _, block in
                            blockView(block)
                        }
                    }
                }

                if let actionError {
                    Notice(text: actionError, icon: "circle-alert", tone: .danger)
                }

                if canInteract && atSelectionLimit {
                    Text("Selection limit reached (\(SurfaceBounds.maxSelectedIDs) max)")
                        .font(Theme.micro)
                        .foregroundStyle(Theme.muted)
                }

                if hasActions {
                    InsetDivider(color: Theme.lineSoft)
                    actionsRow
                }
            }
        }
        .onChange(of: doc.rev) { _, newRev in
            guard newRev != syncedRevision else { return }
            syncedRevision = newRev
            syncInteractiveState()
        }
        .onChange(of: doc.surfaceID) {
            syncedRevision = doc.rev
            selectedChoiceIDs = [:]
            checkedIDs = doc.initialChecklistSelections()
            sendingActionID = nil
            pendingConfirmAction = nil
            actionError = nil
        }
        .confirmationDialog(
            pendingConfirmAction.map { "Confirm “\($0.label)”?" } ?? "Confirm action?",
            isPresented: Binding(
                get: { pendingConfirmAction != nil },
                set: { if !$0 { pendingConfirmAction = nil } }
            ),
            titleVisibility: .visible
        ) {
            if let action = pendingConfirmAction {
                Button(
                    action.label,
                    role: action.style == .destructive ? .destructive : nil
                ) {
                    pendingConfirmAction = nil
                    submit(action)
                }
            }
            Button("Cancel", role: .cancel) {
                pendingConfirmAction = nil
            }
        } message: {
            Text("Sends this action for “\(doc.title)” to your Mac.")
        }
    }

    // MARK: - Header

    private var header: some View {
        VStack(alignment: .leading, spacing: DS.s2) {
            HStack(spacing: DS.s2) {
                StatusPill(
                    label: doc.kind.displayTitle,
                    tone: doc.kind.headerTone,
                    icon: doc.kind.glyph,
                    dot: false,
                    compact: true
                )
                if showReadOnlyBadge {
                    StatusPill(
                        label: "Read-only",
                        tone: .neutral,
                        icon: "eye",
                        dot: false,
                        compact: true
                    )
                }
                Spacer(minLength: DS.s1)
                if doc.rev <= 999_999 {
                    Text("v\(doc.rev)")
                        .font(Theme.monoSmall)
                        .foregroundStyle(Theme.muted)
                        .lineLimit(1)
                        .accessibilityLabel("Revision \(doc.rev)")
                }
            }

            VStack(alignment: .leading, spacing: DS.s1) {
                Text(doc.title)
                    .font(Theme.cardTitle)
                    .foregroundStyle(Theme.ink)
                    .fixedSize(horizontal: false, vertical: true)

                if let subtitle = doc.subtitle, !subtitle.isEmpty {
                    Text(subtitle)
                        .font(Theme.secondary)
                        .foregroundStyle(Theme.muted)
                        .lineSpacing(2)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
    }

    // MARK: - Blocks

    @ViewBuilder
    private func blockView(_ block: SurfaceBlock) -> some View {
        switch block {
        case .markdown(let text):
            RichInlineText(text)
                .foregroundStyle(Theme.ink)

        case .metrics(let items):
            metricsBlock(items)

        case .keyValue(let rows):
            GroupedListCard(
                background: Theme.surfaceInset,
                borderColor: Theme.lineSoft,
                cornerRadius: DS.rControl
            ) {
                ForEach(Array(rows.enumerated()), id: \.offset) { index, row in
                    if index > 0 {
                        InsetDivider(inset: DS.s3, color: Theme.lineSoft)
                    }
                    KeyValueRow(label: row.key, value: row.value, axis: .horizontal)
                        .padding(.horizontal, DS.s3)
                        .padding(.vertical, DS.s2)
                }
            }

        case .diff(let path, let additions, let deletions, let hunk):
            DiffView(
                patch: hunk,
                title: path,
                additionsOverride: Int(additions),
                deletionsOverride: Int(deletions)
            )

        case .choices(let groupID, let prompt, let multi, let options):
            choicesBlock(groupID: groupID, prompt: prompt, multi: multi, options: options)

        case .checklist(let groupID, let items):
            checklistBlock(groupID: groupID, items: items)

        case .timeline(let steps):
            timelineBlock(steps)

        case .code(let language, let text):
            CodeBlock(
                text: text,
                label: language,
                copyable: true,
                copyAccessibilityLabel: "Copy \(language ?? "code") snippet",
                maxHeight: 260,
                inset: true
            )

        case .notice(let tone, let text):
            Notice(text: text, icon: tone.glyph, tone: tone.statusTone)

        case .progress(let label, let current, let total):
            progressBlock(label: label, current: current, total: total)
        }
    }

    private func metricsBlock(_ items: [SurfaceMetric]) -> some View {
        let columnCount: Int
        if dynamicTypeSize.isAccessibilitySize || items.count == 1 {
            columnCount = 1
        } else if items.count == 3 {
            columnCount = 3
        } else {
            columnCount = 2
        }
        let columns = Array(
            repeating: GridItem(.flexible(minimum: 0), spacing: DS.s2, alignment: .top),
            count: columnCount
        )

        return LazyVGrid(columns: columns, alignment: .leading, spacing: DS.s2) {
            ForEach(Array(items.enumerated()), id: \.offset) { _, metric in
                let tone = metric.tone.statusTone
                VStack(alignment: .leading, spacing: DS.s1) {
                    Text(metric.label)
                        .font(Theme.micro)
                        .foregroundStyle(Theme.muted)
                        .lineLimit(2)
                    Text(metric.value)
                        .font(Theme.sectionTitle.monospacedDigit())
                        .foregroundStyle(metric.tone == .neutral ? Theme.ink : tone.foreground)
                        .lineLimit(1)
                        .minimumScaleFactor(0.75)
                }
                .padding(.horizontal, DS.s3)
                .padding(.vertical, DS.s2 + 2)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    metric.tone == .neutral ? Theme.surfaceInset : tone.background,
                    in: RoundedRectangle(cornerRadius: DS.rControl, style: .continuous)
                )
                .overlay {
                    RoundedRectangle(cornerRadius: DS.rControl, style: .continuous)
                        .strokeBorder(
                            metric.tone == .neutral ? Theme.lineSoft : tone.border,
                            lineWidth: DS.hairline
                        )
                }
                .accessibilityElement(children: .combine)
            }
        }
    }

    private func choicesBlock(
        groupID: String,
        prompt: String,
        multi: Bool,
        options: [SurfaceChoice]
    ) -> some View {
        let selection = selectedChoiceIDs[groupID] ?? []

        return VStack(alignment: .leading, spacing: DS.s2) {
            if !prompt.isEmpty {
                HStack(alignment: .firstTextBaseline, spacing: DS.s2) {
                    Text(prompt)
                        .font(Theme.secondary.weight(.semibold))
                        .foregroundStyle(Theme.ink)
                        .fixedSize(horizontal: false, vertical: true)
                    if multi {
                        Spacer(minLength: DS.s1)
                        Text("Multi-select")
                            .font(Theme.micro)
                            .foregroundStyle(Theme.muted)
                    }
                }
            }

            VStack(spacing: DS.s2) {
                ForEach(options) { option in
                    let isSelected = selection.contains(option.id)
                    Button {
                        toggleChoice(groupID: groupID, optionID: option.id, multi: multi)
                    } label: {
                        HStack(alignment: .center, spacing: DS.s3) {
                            choiceIndicator(selected: isSelected, multi: multi)
                            VStack(alignment: .leading, spacing: DS.s0_5) {
                                Text(option.label)
                                    .font(Theme.rowTitle)
                                    .foregroundStyle(canInteract ? Theme.ink : Theme.muted)
                                    .fixedSize(horizontal: false, vertical: true)
                                if let description = option.description, !description.isEmpty {
                                    Text(description)
                                        .font(Theme.meta)
                                        .foregroundStyle(Theme.muted)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                            }
                            Spacer(minLength: 0)
                        }
                        .padding(.horizontal, DS.s3)
                        .padding(.vertical, DS.s2 + 2)
                        .frame(maxWidth: .infinity, minHeight: DS.minTap, alignment: .leading)
                        .background(
                            isSelected ? Theme.selectedBg : Theme.surfaceField,
                            in: RoundedRectangle(cornerRadius: DS.rControl, style: .continuous)
                        )
                        .overlay {
                            RoundedRectangle(cornerRadius: DS.rControl, style: .continuous)
                                .strokeBorder(
                                    isSelected ? Theme.accent.opacity(0.55) : Theme.line,
                                    lineWidth: isSelected ? DS.borderWidth : DS.hairline
                                )
                        }
                        .contentShape(RoundedRectangle(cornerRadius: DS.rControl, style: .continuous))
                    }
                    .buttonStyle(TactilePressStyle(cornerRadius: DS.rControl))
                    .disabled(!canInteract || sendingActionID != nil || (multi && !isSelected && atSelectionLimit))
                    .accessibilityAddTraits(isSelected ? [.isSelected] : [])
                    .accessibilityHint(multi ? "Toggles option" : "Selects option")
                }
            }
        }
    }

    @ViewBuilder
    private func choiceIndicator(selected: Bool, multi: Bool) -> some View {
        if multi {
            checkboxIndicator(checked: selected)
        } else {
            ZStack {
                Circle()
                    .fill(Theme.surface)
                    .frame(width: 20, height: 20)
                Circle()
                    .strokeBorder(selected ? Theme.accent : Theme.inputBorder, lineWidth: selected ? 1.75 : 1.5)
                    .frame(width: 20, height: 20)
                if selected {
                    Circle()
                        .fill(Theme.accent)
                        .frame(width: 10, height: 10)
                }
            }
            .accessibilityHidden(true)
        }
    }

    private func checkboxIndicator(checked: Bool) -> some View {
        ZStack {
            RoundedRectangle(cornerRadius: DS.rChip, style: .continuous)
                .fill(checked ? Theme.accent : Theme.surface)
                .frame(width: 20, height: 20)
            if checked {
                Glyph("check", size: 12)
                    .foregroundStyle(Theme.accentInk)
            } else {
                RoundedRectangle(cornerRadius: DS.rChip, style: .continuous)
                    .strokeBorder(Theme.inputBorder, lineWidth: 1.5)
                    .frame(width: 20, height: 20)
            }
        }
        .accessibilityHidden(true)
    }

    private func checklistBlock(groupID: String, items: [SurfaceChecklistItem]) -> some View {
        let selected = checkedIDs[groupID] ?? []

        return GroupedListCard(
            background: Theme.surfaceInset,
            borderColor: Theme.lineSoft,
            cornerRadius: DS.rControl
        ) {
            ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                if index > 0 {
                    InsetDivider(inset: DS.s3, color: Theme.lineSoft)
                }
                let isChecked = selected.contains(item.id)
                Button {
                    toggleChecklist(groupID: groupID, itemID: item.id)
                } label: {
                    HStack(alignment: .center, spacing: DS.s3) {
                        checkboxIndicator(checked: isChecked)
                        Text(item.label)
                            .font(Theme.secondary)
                            .foregroundStyle(isChecked ? Theme.muted : (canInteract ? Theme.ink : Theme.muted))
                            .fixedSize(horizontal: false, vertical: true)
                        Spacer(minLength: 0)
                    }
                    .padding(.horizontal, DS.s3)
                    .padding(.vertical, DS.s2)
                    .frame(maxWidth: .infinity, minHeight: DS.minTap, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(TactilePressStyle(cornerRadius: 0))
                .disabled(!canInteract || sendingActionID != nil || (!isChecked && atSelectionLimit))
                .accessibilityValue(isChecked ? "Checked" : "Unchecked")
                .accessibilityHint("Toggles checklist item")
            }
        }
    }

    private func timelineBlock(_ steps: [SurfaceTimelineStep]) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(steps.enumerated()), id: \.offset) { index, step in
                let isLast = index == steps.count - 1
                HStack(alignment: .top, spacing: DS.s3) {
                    VStack(spacing: 0) {
                        timelineMarker(step.status)
                            .frame(width: 18, height: 20)
                        if !isLast {
                            Rectangle()
                                .fill(step.status == .done ? Theme.success.opacity(0.45) : Theme.line)
                                .frame(width: 1.5)
                                .frame(maxHeight: .infinity)
                                .padding(.vertical, 2)
                                .accessibilityHidden(true)
                        }
                    }

                    VStack(alignment: .leading, spacing: DS.s0_5) {
                        Text(step.label)
                            .font(Theme.secondary.weight(step.status == .active ? .semibold : .medium))
                            .foregroundStyle(timelineLabelColor(step.status))
                            .fixedSize(horizontal: false, vertical: true)
                        if let detail = step.detail, !detail.isEmpty {
                            Text(detail)
                                .font(Theme.meta)
                                .foregroundStyle(Theme.muted)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    .padding(.bottom, isLast ? 0 : DS.s3)
                    Spacer(minLength: 0)
                }
                .accessibilityElement(children: .combine)
                .accessibilityLabel("\(step.label), \(timelineStatusWord(step.status))\(step.detail.map { ", \($0)" } ?? "")")
            }
        }
        .padding(.horizontal, DS.s1)
    }

    @ViewBuilder
    private func timelineMarker(_ status: TimelineStatus) -> some View {
        switch status {
        case .pending:
            Circle()
                .strokeBorder(Theme.hairlineStrong, lineWidth: 1.5)
                .frame(width: 12, height: 12)
                .accessibilityHidden(true)
        case .active:
            ZStack {
                Circle()
                    .fill(Theme.accentTint)
                    .frame(width: 16, height: 16)
                StatusDot(color: Theme.accent, size: 7, pulsing: true)
            }
            .accessibilityHidden(true)
        case .done:
            Glyph("circle-check", size: 15)
                .foregroundStyle(Theme.success)
        case .failed:
            Glyph("circle-x", size: 15)
                .foregroundStyle(Theme.danger)
        }
    }

    private func timelineLabelColor(_ status: TimelineStatus) -> Color {
        switch status {
        case .pending: Theme.muted
        case .active: Theme.ink
        case .done: Theme.ink
        case .failed: Theme.danger
        }
    }

    private func timelineStatusWord(_ status: TimelineStatus) -> String {
        switch status {
        case .pending: "pending"
        case .active: "in progress"
        case .done: "done"
        case .failed: "failed"
        }
    }

    private func progressBlock(label: String, current: UInt32, total: UInt32) -> some View {
        let fraction: Double = total > 0 ? min(1, max(0, Double(current) / Double(total))) : 0
        let percent = Int((fraction * 100).rounded())

        return VStack(alignment: .leading, spacing: DS.s2) {
            HStack(alignment: .firstTextBaseline, spacing: DS.s2) {
                Text(label)
                    .font(Theme.secondary.weight(.medium))
                    .foregroundStyle(Theme.ink)
                    .lineLimit(2)
                Spacer(minLength: DS.s2)
                Text("\(current) / \(total)")
                    .font(Theme.monoSmall.monospacedDigit())
                    .foregroundStyle(Theme.muted)
                    .lineLimit(1)
            }

            GeometryReader { proxy in
                let width = max(0, proxy.size.width * fraction)
                ZStack(alignment: .leading) {
                    Capsule()
                        .fill(Theme.sunken)
                        .overlay {
                            Capsule().strokeBorder(Theme.line, lineWidth: DS.hairline)
                        }
                    if width > 0 {
                        Capsule()
                            .fill(Theme.accent)
                            .frame(width: max(8, width))
                            .animation(reduceMotion ? nil : DS.springContent, value: fraction)
                    }
                }
            }
            .frame(height: 8)
            .accessibilityHidden(true)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(label)
        .accessibilityValue("\(current) of \(total), \(percent) percent")
    }

    // MARK: - Actions

    private var actionsUseHorizontalRow: Bool {
        guard doc.actions.count == 2, !dynamicTypeSize.isAccessibilitySize else { return false }
        let maxLen = doc.actions.map(\.label.count).max() ?? 0
        let totalLen = doc.actions.reduce(0) { $0 + $1.label.count }
        return maxLen <= 16 && totalLen <= 22
    }

    @ViewBuilder
    private var actionsRow: some View {
        if actionsUseHorizontalRow {
            HStack(spacing: DS.s2) {
                ForEach(doc.actions) { action in
                    actionButton(action)
                }
            }
        } else {
            VStack(spacing: DS.s2) {
                ForEach(doc.actions) { action in
                    actionButton(action)
                }
            }
        }
    }

    @ViewBuilder
    private func actionButton(_ action: SurfaceAction) -> some View {
        let isSendingThis = sendingActionID == action.id
        let label = LoadingLabel(
            title: action.label,
            loadingTitle: "Sending…",
            isLoading: isSendingThis,
            tint: action.style == .primary ? Theme.accentInk : (action.style == .destructive ? Theme.danger : Theme.ink)
        )
        .lineLimit(1)
        let tap = {
            actionError = nil
            if action.requiresConfirm {
                pendingConfirmAction = action
            } else {
                submit(action)
            }
        }

        switch action.style {
        case .primary:
            Button(action: tap) { label }
                .buttonStyle(PrimaryAction(isLoading: isSendingThis))
                .disabled(!actionsEnabled)
        case .secondary:
            Button(action: tap) { label }
                .buttonStyle(SecondaryAction(isLoading: isSendingThis))
                .disabled(!actionsEnabled)
        case .destructive:
            Button(action: tap) { label }
                .buttonStyle(DestructiveAction(isLoading: isSendingThis))
                .disabled(!actionsEnabled)
        }
    }

    // MARK: - Interaction State

    private func toggleChoice(groupID: String, optionID: String, multi: Bool) {
        UISelectionFeedbackGenerator().selectionChanged()
        var current = selectedChoiceIDs[groupID] ?? []
        if multi {
            if current.contains(optionID) {
                current.remove(optionID)
            } else if !atSelectionLimit {
                current.insert(optionID)
            } else {
                return
            }
        } else {
            current = [optionID]
        }
        selectedChoiceIDs[groupID] = current
    }

    private func toggleChecklist(groupID: String, itemID: String) {
        UISelectionFeedbackGenerator().selectionChanged()
        var current = checkedIDs[groupID] ?? []
        if current.contains(itemID) {
            current.remove(itemID)
        } else if !atSelectionLimit {
            current.insert(itemID)
        } else {
            return
        }
        checkedIDs[groupID] = current
    }

    private func syncInteractiveState() {
        let nextChecked = doc.initialChecklistSelections()
        var validChoiceGroups: [String: Set<String>] = [:]
        for block in doc.blocks {
            if case let .choices(groupID, _, _, options) = block {
                validChoiceGroups[groupID] = Set(options.map(\.id))
            }
        }
        var nextChoices: [String: Set<String>] = [:]
        for (groupID, validIDs) in validChoiceGroups {
            if let existing = selectedChoiceIDs[groupID] {
                let retained = existing.intersection(validIDs)
                if !retained.isEmpty { nextChoices[groupID] = retained }
            }
        }
        selectedChoiceIDs = nextChoices
        checkedIDs = nextChecked
    }

    private func submit(_ action: SurfaceAction) {
        guard canInteract, sendingActionID == nil, let onAction else { return }
        let selected = doc.collectSelectedIDs(choices: selectedChoiceIDs, checked: checkedIDs)
        sendingActionID = action.id
        Task {
            let ok = await onAction(action, selected, nil)
            await MainActor.run {
                sendingActionID = nil
                if !ok {
                    actionError = "Couldn’t send “\(action.label)”. Check your connection and try again."
                }
            }
        }
    }
}
