import SwiftUI
import UIKit

@MainActor
final class EdithAppDelegate: NSObject, UIApplicationDelegate {
    private static weak var attachedManager: NotificationManager?
    private static var pendingToken: Data?

    static func attach(_ manager: NotificationManager) {
        attachedManager = manager
        if let token = pendingToken {
            pendingToken = nil
            manager.didRegisterRemoteToken(token)
        }
    }

    func application(
        _ application: UIApplication,
        didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data
    ) {
        if let manager = Self.attachedManager {
            manager.didRegisterRemoteToken(deviceToken)
        } else {
            Self.pendingToken = deviceToken
        }
    }

    func application(
        _ application: UIApplication,
        didFailToRegisterForRemoteNotificationsWithError error: Error
    ) {
        Self.attachedManager?.didFailRemoteRegistration(error)
    }
}

@main
struct EdithApp: App {
    @UIApplicationDelegateAdaptor(EdithAppDelegate.self) private var appDelegate
    @StateObject private var model = AppModel()
    @Environment(\.scenePhase) private var phase
    @AppStorage("appearance") private var appearance = "system"

    var body: some Scene {
        WindowGroup {
            FleetView()
                .environmentObject(model)
                .environmentObject(model.relay)
                .environmentObject(model.notifications)
                .tint(Theme.accent)
                .preferredColorScheme(appearance == "system" ? nil : appearance == "dark" ? .dark : .light)
                .onAppear {
                    EdithAppDelegate.attach(model.notifications)
                    model.setAppActive(phase == .active)
                }
                .onChange(of: phase) { _, newPhase in
                    model.setAppActive(newPhase == .active)
                }
                .task(id: phase == .active ? model.pollingID : nil) {
                    guard phase == .active else { return }
                    EdithAppDelegate.attach(model.notifications)
                    await model.notifications.refresh()
                    await model.syncAPNsRegistration()
                    model.syncNotifications()
                    while !Task.isCancelled {
                        await model.refresh()
                        await model.refreshCapabilities()
                        do { try await Task.sleep(for: .seconds(15)) } catch { return }
                    }
                }
        }
    }
}
