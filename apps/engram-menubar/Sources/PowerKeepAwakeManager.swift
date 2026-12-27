import Foundation
import IOKit.pwr_mgt

/// Abstraction over macOS sleep-assertion management so lifecycle transitions can be tested deterministically.
protocol SleepAssertionDriver: AnyObject {
    var isHeld: Bool { get }
    func acquire(reason: String) -> Bool
    func release()
}

/// Real IOKit power-management driver that acquires `kIOPMAssertionTypePreventUserIdleSystemSleep`.
final class IOKitSleepAssertionDriver: SleepAssertionDriver {
    private var assertionID: IOPMAssertionID = 0
    private(set) var isHeld: Bool = false

    func acquire(reason: String) -> Bool {
        if isHeld { return true }
        var createdID: IOPMAssertionID = 0
        let status = IOPMAssertionCreateWithName(
            kIOPMAssertionTypePreventUserIdleSystemSleep as CFString,
            IOPMAssertionLevel(kIOPMAssertionLevelOn),
            reason as CFString,
            &createdID
        )
        guard status == kIOReturnSuccess else {
            isHeld = false
            return false
        }
        assertionID = createdID
        isHeld = true
        return true
    }

    func release() {
        guard isHeld else { return }
        IOPMAssertionRelease(assertionID)
        assertionID = 0
        isHeld = false
    }

    deinit {
        release()
    }
}

/// Manages a macOS user-idle system sleep assertion while live agent sessions are running.
final class PowerKeepAwakeManager: ObservableObject {
    static let userDefaultsKey = "edith.keepMacAwakeWhileSessionsRun"

    @Published var keepAwakeEnabled: Bool {
        didSet {
            defaults.set(keepAwakeEnabled, forKey: Self.userDefaultsKey)
            reconcileAssertion()
        }
    }

    @Published private(set) var activeSessionCount: Int = 0
    @Published private(set) var isAssertionHeld: Bool = false
    @Published private(set) var lastError: String?

    private let driver: SleepAssertionDriver
    private let defaults: UserDefaults

    init(
        driver: SleepAssertionDriver = IOKitSleepAssertionDriver(),
        defaults: UserDefaults = .standard
    ) {
        self.driver = driver
        self.defaults = defaults
        self.keepAwakeEnabled = defaults.bool(forKey: Self.userDefaultsKey)
        reconcileAssertion()
    }

    var statusText: String {
        if !keepAwakeEnabled {
            return "Off · Mac sleeps normally"
        }
        if activeSessionCount > 0 && isAssertionHeld {
            let noun = activeSessionCount == 1 ? "session" : "sessions"
            return "Awake · \(activeSessionCount) live \(noun)"
        }
        if activeSessionCount > 0, lastError != nil {
            return "Unavailable · Mac may sleep"
        }
        return "Standby · activates on live session"
    }

    func updateActiveSessionCount(_ count: Int) {
        let clamped = max(0, count)
        if activeSessionCount != clamped {
            activeSessionCount = clamped
        }
        reconcileAssertion()
    }

    func reconcileAssertion() {
        let shouldHold = keepAwakeEnabled && activeSessionCount > 0
        if shouldHold {
            if !driver.isHeld {
                let noun = activeSessionCount == 1 ? "session" : "sessions"
                let reason = "Edith: keeping Mac awake for \(activeSessionCount) live agent \(noun)"
                let acquired = driver.acquire(reason: reason)
                isAssertionHeld = acquired && driver.isHeld
                lastError = isAssertionHeld ? nil : "macOS declined the sleep assertion."
            } else {
                isAssertionHeld = true
                lastError = nil
            }
        } else {
            if driver.isHeld {
                driver.release()
            }
            isAssertionHeld = false
            lastError = nil
        }
    }

    func releaseForShutdown() {
        if driver.isHeld {
            driver.release()
        }
        isAssertionHeld = false
    }

    deinit {
        driver.release()
    }
}
