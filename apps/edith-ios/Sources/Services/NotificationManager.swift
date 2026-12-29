import Combine
import Foundation
import UIKit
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

    static var apnsEnvironment: String {
        #if DEBUG
        "sandbox"
        #else
        "production"
        #endif
    }

    private enum Identifier {
        static let prefix = "edith.pending."
        static let approve = "EDITH_APPROVE"
        static let deny = "EDITH_DENY"
        static let reply = "EDITH_REPLY"
    }

    @Published private(set) var authorizationStatus: UNAuthorizationStatus = .notDetermined
    @Published private(set) var errorMessage: String?
    @Published private(set) var deviceToken: String?
    @Published private(set) var pushRegistered = false
    @Published private(set) var pushStatusNote: String?
    var onAction: (@MainActor @Sendable (String, String?, Action) async -> Void)?
    var onDeviceToken: (@MainActor @Sendable (String, String) async -> Void)?
    var onRemoteAction: (@MainActor @Sendable (String, Kind, Action) async -> Void)?
    var shouldSuppressPresentation: (@MainActor @Sendable (UNNotification) -> Bool)?

    private let center = UNUserNotificationCenter.current()
    private var scheduling: [String: UUID] = [:]
    #if DEBUG
    private var lockedForTesting = false
    #endif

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

    var isAuthorized: Bool {
        [.authorized, .provisional, .ephemeral].contains(authorizationStatus)
    }

    var isPushActive: Bool {
        isAuthorized && pushRegistered
    }

    func refresh() async {
        #if DEBUG
        if lockedForTesting { return }
        #endif
        authorizationStatus = await center.notificationSettings().authorizationStatus
        if isAuthorized {
            UIApplication.shared.registerForRemoteNotifications()
        }
    }

    func requestPermission() async {
        errorMessage = nil
        do {
            let granted = try await center.requestAuthorization(options: [.alert, .sound, .badge])
            if granted {
                UIApplication.shared.registerForRemoteNotifications()
            }
        } catch {
            errorMessage = "Couldn’t request notifications. Check Settings and try again."
        }
        await refresh()
    }

    func didRegisterRemoteToken(_ data: Data) {
        let hex = data.map { String(format: "%02x", $0) }.joined()
        deviceToken = hex
        let env = Self.apnsEnvironment
        Task { [weak self] in
            await self?.onDeviceToken?(hex, env)
        }
    }

    func didFailRemoteRegistration(_ error: Error) {
        #if targetEnvironment(simulator)
        _ = error
        #else
        pushRegistered = false
        pushStatusNote = "Couldn’t register for push alerts right now."
        #endif
    }

    func setPushRegistered(_ registered: Bool, note: String? = nil) {
        pushRegistered = registered
        pushStatusNote = note
    }

    /// Use an opaque request ID. Keep operations, session output and keys off the lock screen.
    func schedule(id: String, kind: Kind, requestID: String? = nil) async {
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
        if let requestID, !requestID.isEmpty {
            content.userInfo = ["requestID": requestID]
        }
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
        let suppressed = await MainActor.run {
            self.shouldSuppressPresentation?(notification) ?? false
        }
        return suppressed ? [] : [.banner, .list, .sound]
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse
    ) async {
        let request = response.notification.request
        let isRemote = request.trigger is UNPushNotificationTrigger || request.content.userInfo["edith"] != nil

        if isRemote {
            guard let edith = request.content.userInfo["edith"] as? [AnyHashable: Any],
                  let requestId = edith["requestId"] as? String,
                  !requestId.isEmpty else { return }
            let kind = Kind(rawValue: request.content.categoryIdentifier) ?? .review
            guard let action = Self.mapAction(kind: kind, response: response) else { return }
            await onRemoteAction?(requestId, kind, action)
            return
        }

        guard request.trigger == nil, request.identifier.hasPrefix(Identifier.prefix),
              let kind = Kind(rawValue: request.content.categoryIdentifier) else { return }
        let id = String(request.identifier.dropFirst(Identifier.prefix.count))
        let requestID = (request.content.userInfo["requestID"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        guard !id.isEmpty, let action = Self.mapAction(kind: kind, response: response) else { return }
        await onAction?(id, requestID, action)
    }

    private nonisolated static func mapAction(kind: Kind, response: UNNotificationResponse) -> Action? {
        switch (kind, response.actionIdentifier) {
        case (_, UNNotificationDefaultActionIdentifier): return .open
        case (.permission, Identifier.approve): return .approve
        case (.permission, Identifier.deny): return .deny
        case (.question, Identifier.reply):
            guard let input = response as? UNTextInputNotificationResponse,
                  !input.userText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
            return .reply(input.userText)
        default: return nil
        }
    }

    #if DEBUG
    func installForTesting(
        authorizationStatus: UNAuthorizationStatus,
        pushRegistered: Bool = false,
        pushStatusNote: String? = nil,
        errorMessage: String? = nil
    ) {
        self.lockedForTesting = true
        self.authorizationStatus = authorizationStatus
        self.pushRegistered = pushRegistered
        self.pushStatusNote = pushStatusNote
        self.errorMessage = errorMessage
    }
    #endif
}
