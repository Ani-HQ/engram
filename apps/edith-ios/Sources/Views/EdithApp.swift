import SwiftUI

@main
struct EdithApp: App {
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
                .task(id: phase == .active ? model.pollingID : nil) {
                    guard phase == .active else { return }
                    await model.notifications.refresh()
                    model.syncNotifications()
                    while !Task.isCancelled {
                        await model.refresh()
                        do { try await Task.sleep(for: .seconds(15)) } catch { return }
                    }
                }
        }
    }
}
