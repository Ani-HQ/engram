import Combine
import Foundation
import UserNotifications

@MainActor
final class NotificationManager: NSObject, ObservableObject, UNUserNotificationCenterDelegate {
    enum Kind: String {
        case permission = "EDITH_PERMISSION"
        case question = "EDITH_QUESTION"
        case review = ""
    }

    enum Action: Sendable, Equatable {
        case approve, deny, reply(String), open
    }

    private enum Identifier {
        static let prefix = "edith.pending."
        static let approve = "EDITH_APPROVE"
        static let deny = "EDITH_DENY"
        static let reply = "EDITH_REPLY"
    }

    @Published private(set) var authorizationStatus: UNAuthorizationStatus = .notDetermined
    @Published private(set) var errorMessage: String?
    var onAction: (@MainActor @Sendable (String, Action) async -> Void)?

    private let center = UNUserNotificationCenter.current()
    private var scheduling: [String: UUID] = [:]

    override init() {
        super.init()
        center.delegate = self
        let approve = UNNotificationAction(identifier: Identifier.approve, title: "Approve",
                                           options: [.authenticationRequired, .foreground])
        let deny = UNNotificationAction(identifier: Identifier.deny, title: "Deny",
                                        options: [.authenticationRequired, .foreground, .destructive])
        let reply = UNTextInputNotificationAction(
            identifier: Identifier.reply, title: "Quick Reply", options: [.authenticationRequired, .foreground],
            textInputButtonTitle: "Send", textInputPlaceholder: "Type a reply"
        )
        center.setNotificationCategories([
            UNNotificationCategory(identifier: Kind.permission.rawValue, actions: [approve, deny],
                                   intentIdentifiers: [], options: []),
            UNNotificationCategory(identifier: Kind.question.rawValue, actions: [reply],
                                   intentIdentifiers: [], options: [])
        ])
    }

    func refresh() async {
        authorizationStatus = await center.notificationSettings().authorizationStatus
    }

    func requestPermission() async {
        errorMessage = nil
        do {
            _ = try await center.requestAuthorization(options: [.alert, .sound])
        } catch {
            errorMessage = "Couldn’t request notifications. Check Settings and try again."
        }
        await refresh()
    }

    /// Use an opaque request ID. Keep operations, session output and keys off the lock screen.
    func schedule(id: String, kind: Kind) async {
        guard !id.isEmpty, scheduling[id] == nil else { return }
        let ticket = UUID()
        scheduling[id] = ticket
        defer {
            if scheduling[id] == ticket { scheduling[id] = nil }
        }
        await refresh()
        guard scheduling[id] == ticket, !Task.isCancelled,
              [.authorized, .provisional, .ephemeral].contains(authorizationStatus) else { return }
        let content = UNMutableNotificationContent()
        switch kind {
        case .permission: content.title = "Permission requested"
        case .question: content.title = "An agent has a question"
        case .review: content.title = "Review needed"
        }
        content.body = "Open Edith to review the request."
        content.categoryIdentifier = kind.rawValue
        content.sound = .default
        let identifier = Identifier.prefix + id
        do {
            try await center.add(UNNotificationRequest(identifier: identifier, content: content, trigger: nil))
            // A resolution can arrive while the system accepts the notification.
            if scheduling[id] == nil { center.removeDeliveredNotifications(withIdentifiers: [identifier]) }
        } catch {
            errorMessage = "Couldn’t deliver an alert. Check pending requests in Edith."
        }
    }

    func remove(ids: [String]) {
        guard !ids.isEmpty else { return }
        for id in ids { scheduling[id] = nil }
        let identifiers = ids.map { Identifier.prefix + $0 }
        center.removePendingNotificationRequests(withIdentifiers: identifiers)
        center.removeDeliveredNotifications(withIdentifiers: identifiers)
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        [.banner, .list, .sound]
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse
    ) async {
        let request = response.notification.request
        guard request.trigger == nil, request.identifier.hasPrefix(Identifier.prefix),
              let kind = Kind(rawValue: request.content.categoryIdentifier) else { return }
        let id = String(request.identifier.dropFirst(Identifier.prefix.count))
        guard !id.isEmpty else { return }
        let action: Action
        switch (kind, response.actionIdentifier) {
        case (_, UNNotificationDefaultActionIdentifier): action = .open
        case (.permission, Identifier.approve): action = .approve
        case (.permission, Identifier.deny): action = .deny
        case (.question, Identifier.reply):
            guard let input = response as? UNTextInputNotificationResponse,
                  !input.userText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
            action = .reply(input.userText)
        default: return
        }
        await onAction?(id, action)
    }
}
