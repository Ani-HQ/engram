import SwiftUI

struct SuperAgentSessionCandidate: Decodable, Equatable, Identifiable {
    let id: String
    let runtime: String
    let label: String
    let repoKey: String
    let repoName: String
    let sessionId: String?
    let state: String
    let isDesktopBridge: Bool
    let activityDetail: String?
    let latestFeed: String?
}

struct SuperAgentPermissionCandidate: Decodable, Equatable, Identifiable {
    let id: String
    let runtime: String
    let sessionId: String
    let repoKey: String?
    let summary: String
}

enum SuperAgentRoutePayload: Equatable {
    case summary(headline: String, lines: [String], workingCount: Int, waitingCount: Int)
    case steer(target: SuperAgentSessionCandidate, prompt: String, confidence: String)
    case decideGate(ticket: SuperAgentPermissionCandidate, approve: Bool, confidence: String)
    case ambiguous(prompt: String, message: String, candidates: [SuperAgentSessionCandidate])
    case empty(message: String)
}

extension SuperAgentRoutePayload: Decodable {
    private enum CodingKeys: String, CodingKey {
        case kind, headline, lines, workingCount, waitingCount
        case target, prompt, confidence, ticket, approve, message, candidates
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let kind = try c.decode(String.self, forKey: .kind)
        switch kind {
        case "summary":
            self = .summary(
                headline: try c.decode(String.self, forKey: .headline),
                lines: try c.decodeIfPresent([String].self, forKey: .lines) ?? [],
                workingCount: try c.decodeIfPresent(Int.self, forKey: .workingCount) ?? 0,
                waitingCount: try c.decodeIfPresent(Int.self, forKey: .waitingCount) ?? 0
            )
        case "steer":
            self = .steer(
                target: try c.decode(SuperAgentSessionCandidate.self, forKey: .target),
                prompt: try c.decode(String.self, forKey: .prompt),
                confidence: try c.decodeIfPresent(String.self, forKey: .confidence) ?? "medium"
            )
        case "decideGate":
            self = .decideGate(
                ticket: try c.decode(SuperAgentPermissionCandidate.self, forKey: .ticket),
                approve: try c.decode(Bool.self, forKey: .approve),
                confidence: try c.decodeIfPresent(String.self, forKey: .confidence) ?? "medium"
            )
        case "ambiguous":
            self = .ambiguous(
                prompt: try c.decode(String.self, forKey: .prompt),
                message: try c.decode(String.self, forKey: .message),
                candidates: try c.decodeIfPresent([SuperAgentSessionCandidate].self, forKey: .candidates) ?? []
            )
        default:
            self = .empty(
                message: try c.decodeIfPresent(String.self, forKey: .message) ?? "Ask Edith to route to an agent."
            )
        }
    }
}

struct SuperAgentRouteResponse: Decodable, Equatable {
    let ok: Bool
    let dispatched: Bool?
    let error: String?
    let route: SuperAgentRoutePayload?
}

/// Emerald/mint glass "Siri for every agent" command bar inside the macOS Menu Bar popover.
struct SuperAgentCommandCard: View {
    @Binding var prompt: String
    let isLoading: Bool
    let route: SuperAgentRoutePayload?
    let confirmedMessage: String?
    let errorMessage: String?
    let workingCount: Int
    let waitingCount: Int
    let onSubmit: () -> Void
    let onConfirmSend: (String?) -> Void
    let onConfirmGate: (SuperAgentPermissionCandidate, Bool) -> Void
    let onCancel: () -> Void

    @Environment(\.edithRenderContext) private var renderContext
    @Environment(\.displayScale) private var scale

    private var hasActiveRoute: Bool { route != nil || confirmedMessage != nil || errorMessage != nil }

    private var ringColor: Color {
        if confirmedMessage != nil { return EdithBrand.accent }
        if case .decideGate(_, let approve, _) = route {
            return approve ? EdithBrand.accent : EdithBrand.danger
        }
        if errorMessage != nil { return EdithBrand.danger }
        if workingCount > 0 { return EdithBrand.accent }
        return EdithBrand.hairline
    }

    private var statusHint: String {
        switch (workingCount, waitingCount) {
        case (0, 0): return "Ask or steer any agent"
        case (let w, 0): return "\(w) working"
        case (0, let p): return "\(p) waiting"
        case (let w, let p): return "\(w) working · \(p) waiting"
        }
    }

    var body: some View {
        let hairline = 1 / max(1, scale)
        VStack(alignment: .leading, spacing: EdithTokens.Space.sm) {
            HStack(spacing: EdithTokens.Space.xs) {
                if workingCount > 0 || isLoading {
                    EdithPixelLoader(
                        variant: .orbit,
                        size: 14,
                        label: isLoading ? "Routing command" : "\(workingCount) agents working",
                        fixedPhase: renderContext.frozen ? 0.35 : nil,
                        tint: EdithBrand.accent
                    )
                } else {
                    Image(systemName: "sparkles")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(EdithBrand.accent)
                }
                Text("Edith")
                    .font(EdithTokens.Typography.bodyMedium)
                    .foregroundStyle(EdithBrand.ink)
                Spacer(minLength: 0)
                EdithPill(
                    statusHint,
                    tone: workingCount > 0 ? .accent : (waitingCount > 0 ? .warning : .neutral),
                    shape: .capsule,
                    showDot: workingCount > 0 || waitingCount > 0
                )
            }

            HStack(spacing: EdithTokens.Space.xs) {
                EdithTextField(
                    placeholder: "Tell Antigravity, ask Claude, or type “status”…",
                    text: $prompt,
                    minHeight: EdithTokens.Size.compactControl,
                    radius: EdithTokens.Radius.chip
                ) {
                    if !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        onSubmit()
                    }
                }
                Button("Ask", action: onSubmit)
                    .buttonStyle(EdithPrimaryButtonStyle(size: .compact, isLoading: isLoading, loadingVariant: .dots))
                    .disabled(prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || isLoading)
            }

            if let confirmedMessage {
                HStack(spacing: EdithTokens.Space.xs) {
                    Image(systemName: "checkmark.circle.fill")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(EdithBrand.accent)
                    Text(confirmedMessage)
                        .font(EdithTokens.Typography.metadata)
                        .foregroundStyle(EdithBrand.ink)
                        .lineLimit(2)
                    Spacer(minLength: 0)
                    Button("Done", action: onCancel)
                        .buttonStyle(EdithQuietButtonStyle(size: .compact))
                }
                .padding(EdithTokens.Space.sm)
                .background(
                    EdithBrand.accentTint,
                    in: RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous)
                )
            } else if let errorMessage {
                HStack(spacing: EdithTokens.Space.xs) {
                    Image(systemName: "exclamationmark.circle.fill")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(EdithBrand.danger)
                    Text(errorMessage)
                        .font(EdithTokens.Typography.metadata)
                        .foregroundStyle(EdithBrand.ink)
                        .lineLimit(2)
                    Spacer(minLength: 0)
                    Button("Dismiss", action: onCancel)
                        .buttonStyle(EdithQuietButtonStyle(size: .compact))
                }
                .padding(EdithTokens.Space.sm)
                .background(
                    EdithBrand.danger.opacity(0.08),
                    in: RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous)
                )
            } else if let route {
                routePreview(route)
            }
        }
        .padding(EdithTokens.Space.md)
        .background(EdithBrand.surface, in: RoundedRectangle(cornerRadius: EdithTokens.Radius.card, style: .continuous))
        .background {
            if workingCount > 0 || confirmedMessage != nil {
                LinearGradient(
                    colors: [
                        EdithBrand.accent.opacity(0.09),
                        Color.clear,
                        EdithBrand.accent.opacity(0.04),
                    ],
                    startPoint: .topLeading,
                    endPoint: .bottomTrailing
                )
                .clipShape(RoundedRectangle(cornerRadius: EdithTokens.Radius.card, style: .continuous))
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: EdithTokens.Radius.card, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: EdithTokens.Radius.card, style: .continuous)
                .strokeBorder(
                    hasActiveRoute || workingCount > 0 ? ringColor.opacity(0.5) : EdithBrand.hairline,
                    lineWidth: hairline
                )
        )
    }

    @ViewBuilder
    private func routePreview(_ route: SuperAgentRoutePayload) -> some View {
        let hairline = 1 / max(1, scale)
        VStack(alignment: .leading, spacing: EdithTokens.Space.xs) {
            switch route {
            case .summary(let headline, let lines, _, _):
                HStack {
                    Text(headline)
                        .font(EdithTokens.Typography.bodyMedium)
                        .foregroundStyle(EdithBrand.ink)
                    Spacer(minLength: 0)
                    Button("Close", action: onCancel)
                        .buttonStyle(EdithQuietButtonStyle(size: .compact))
                }
                ForEach(Array(lines.prefix(5).enumerated()), id: \.offset) { _, line in
                    Text(line)
                        .font(EdithTokens.Typography.metadata)
                        .foregroundStyle(EdithBrand.muted)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }

            case .steer(let target, let routedPrompt, _):
                HStack(spacing: EdithTokens.Space.xs) {
                    ProviderLogoMark(
                        harness: target.runtime,
                        label: target.label,
                        size: 18,
                        isLive: false,
                        fallbackSymbol: target.isDesktopBridge ? "macwindow" : "terminal"
                    )
                    Text("\(target.label) · \(target.repoName)")
                        .font(EdithTokens.Typography.bodyMedium)
                        .foregroundStyle(EdithBrand.ink)
                        .lineLimit(1)
                    Spacer(minLength: 0)
                    if target.isDesktopBridge {
                        EdithPill("Desktop", tone: .observed, shape: .chip)
                    }
                }
                Text(routedPrompt)
                    .font(EdithTokens.Typography.metadata)
                    .foregroundStyle(EdithBrand.muted)
                    .lineLimit(3)
                HStack(spacing: EdithTokens.Space.xs) {
                    Spacer(minLength: 0)
                    Button("Cancel", action: onCancel)
                        .buttonStyle(EdithQuietButtonStyle(size: .compact))
                    Button("Send") { onConfirmSend(target.id) }
                        .buttonStyle(EdithPrimaryButtonStyle(size: .compact, isLoading: isLoading, loadingVariant: .dots))
                }

            case .decideGate(let ticket, let approve, _):
                Text(approve ? "Approve \(ticket.runtime)?" : "Deny \(ticket.runtime)?")
                    .font(EdithTokens.Typography.bodyMedium)
                    .foregroundStyle(EdithBrand.ink)
                Text(ticket.summary)
                    .font(EdithTokens.Typography.metadata)
                    .foregroundStyle(EdithBrand.muted)
                    .lineLimit(2)
                HStack(spacing: EdithTokens.Space.xs) {
                    Spacer(minLength: 0)
                    Button("Cancel", action: onCancel)
                        .buttonStyle(EdithQuietButtonStyle(size: .compact))
                    Button(approve ? "Approve once" : "Deny") {
                        onConfirmGate(ticket, approve)
                    }
                    .buttonStyle(EdithPrimaryButtonStyle(size: .compact, isLoading: isLoading, loadingVariant: .dots))
                }

            case .ambiguous(_, let message, let candidates):
                HStack {
                    Text(message)
                        .font(EdithTokens.Typography.metadata)
                        .foregroundStyle(EdithBrand.ink)
                    Spacer(minLength: 0)
                    Button("Cancel", action: onCancel)
                        .buttonStyle(EdithQuietButtonStyle(size: .compact))
                }
                ForEach(candidates.prefix(4)) { candidate in
                    ambiguousCandidateButton(candidate, hairline: hairline)
                }

            case .empty(let message):
                HStack {
                    Text(message)
                        .font(EdithTokens.Typography.metadata)
                        .foregroundStyle(EdithBrand.muted)
                    Spacer(minLength: 0)
                    Button("Close", action: onCancel)
                        .buttonStyle(EdithQuietButtonStyle(size: .compact))
                }
            }
        }
        .padding(EdithTokens.Space.sm)
        .background(
            EdithBrand.raised,
            in: RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous)
                .strokeBorder(EdithBrand.hairline, lineWidth: hairline)
        )
    }

    private func ambiguousCandidateButton(_ candidate: SuperAgentSessionCandidate, hairline: CGFloat) -> some View {
        let shape = RoundedRectangle(cornerRadius: EdithTokens.Radius.chip, style: .continuous)
        return Button {
            onConfirmSend(candidate.id)
        } label: {
            HStack(spacing: EdithTokens.Space.xs) {
                ProviderLogoMark(
                    harness: candidate.runtime,
                    label: candidate.label,
                    size: 16,
                    isLive: false,
                    fallbackSymbol: "terminal"
                )
                Text("\(candidate.label) · \(candidate.repoName)")
                    .font(EdithTokens.Typography.metadata)
                    .foregroundStyle(EdithBrand.ink)
                    .lineLimit(1)
                Spacer(minLength: 0)
                Text("Send")
                    .font(EdithTokens.Typography.compact)
                    .foregroundStyle(EdithBrand.accent)
            }
            .padding(.horizontal, EdithTokens.Space.sm)
            .padding(.vertical, EdithTokens.Space.xs)
            .background(EdithBrand.surface, in: shape)
            .overlay(shape.strokeBorder(EdithBrand.hairline, lineWidth: hairline))
        }
        .buttonStyle(.plain)
    }
}
