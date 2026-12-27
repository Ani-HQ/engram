import Darwin
import Foundation

struct AppUpdateRelease: Equatable {
    let shortVersion: String
    let buildVersion: String
    let downloadURL: URL
    let sha256: String?
    let releaseNotesURL: URL?
    let title: String?
}

enum AppUpdateError: LocalizedError, Equatable {
    case invalidFeedURL
    case malformedXML(String)
    case insecureRedirect
    case networkFailure(String)

    var errorDescription: String? {
        switch self {
        case .invalidFeedURL:
            return "Update feed URL is invalid or insecure."
        case .malformedXML(let detail):
            return "Couldn’t parse update feed: \(detail)"
        case .insecureRedirect:
            return "Update feed redirected to an insecure or disallowed address."
        case .networkFailure(let detail):
            return detail
        }
    }
}

/// Zero-dependency Sparkle 2 appcast XML update checker.
final class AppUpdateChecker: ObservableObject {
    enum State: Equatable {
        case idle
        case checking
        case upToDate(currentVersion: String)
        case updateAvailable(AppUpdateRelease)
        case failed(String)
    }

    typealias DataLoader = (URL, @escaping @Sendable (Result<Data, Error>) -> Void) -> Void

    static let defaultFeedURLString = "https://engram.ani.computer/appcast.xml"

    @Published private(set) var state: State = .idle
    @Published private(set) var lastCheckedAt: Date?

    let feedURL: URL?
    let currentShortVersion: String
    let currentBuildVersion: String

    private let dataLoader: DataLoader
    private var checkGeneration: UInt64 = 0

    var availableUpdate: AppUpdateRelease? {
        if case .updateAvailable(let release) = state {
            return release
        }
        return nil
    }

    var isChecking: Bool {
        if case .checking = state { return true }
        return false
    }

    init(
        bundle: Bundle = .main,
        feedURLOverride: String? = nil,
        currentShortVersionOverride: String? = nil,
        currentBuildVersionOverride: String? = nil,
        dataLoader: DataLoader? = nil
    ) {
        let info = bundle.infoDictionary ?? [:]
        let configuredFeed = feedURLOverride
            ?? (info["SUFeedURL"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let candidateFeed = (configuredFeed?.isEmpty == false ? configuredFeed : nil) ?? Self.defaultFeedURLString
        self.feedURL = Self.validateHTTPSURL(candidateFeed)

        let short = currentShortVersionOverride
            ?? (info["CFBundleShortVersionString"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.currentShortVersion = (short?.isEmpty == false ? short : nil) ?? "1.0"

        let build = currentBuildVersionOverride
            ?? (info["CFBundleVersion"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.currentBuildVersion = (build?.isEmpty == false ? build : nil) ?? "0"

        self.dataLoader = dataLoader ?? Self.defaultLoad
    }

    func checkForUpdates() {
        guard let feedURL else {
            state = .failed(AppUpdateError.invalidFeedURL.localizedDescription)
            return
        }
        checkGeneration &+= 1
        let generation = checkGeneration
        state = .checking
        dataLoader(feedURL) { [weak self] result in
            Task { @MainActor in
                guard let self, generation == self.checkGeneration else { return }
                self.lastCheckedAt = Date()
                switch result {
                case .failure(let error):
                    self.state = .failed(error.localizedDescription)
                case .success(let data):
                    do {
                        if let release = try Self.latestRelease(in: data, currentBuild: self.currentBuildVersion) {
                            self.state = .updateAvailable(release)
                        } else {
                            self.state = .upToDate(currentVersion: self.currentShortVersion)
                        }
                    } catch {
                        self.state = .failed(error.localizedDescription)
                    }
                }
            }
        }
    }

    func dismissNotice() {
        switch state {
        case .updateAvailable, .upToDate, .failed:
            state = .idle
        case .idle, .checking:
            break
        }
    }

    private static func defaultLoad(url: URL, completion: @escaping @Sendable (Result<Data, Error>) -> Void) {
        var req = URLRequest(url: url, timeoutInterval: 10.0)
        req.httpMethod = "GET"
        req.setValue("application/rss+xml, application/xml, text/xml;q=0.9", forHTTPHeaderField: "Accept")
        let session = URLSession(configuration: .ephemeral)
        session.dataTask(with: req) { data, response, error in
            defer { session.finishTasksAndInvalidate() }
            if let error {
                completion(.failure(AppUpdateError.networkFailure(error.localizedDescription)))
                return
            }
            guard let http = response as? HTTPURLResponse else {
                completion(.failure(AppUpdateError.networkFailure("No HTTP response from update feed.")))
                return
            }
            if let finalURL = http.url, validateHTTPSURL(finalURL.absoluteString) == nil {
                completion(.failure(AppUpdateError.insecureRedirect))
                return
            }
            guard (200..<300).contains(http.statusCode), let data else {
                completion(.failure(AppUpdateError.networkFailure("Update check failed (HTTP \(http.statusCode)).")))
                return
            }
            completion(.success(data))
        }.resume()
    }

    /// Parses a Sparkle 2 appcast XML document and returns valid HTTPS releases.
    static func parseAppcast(data: Data) throws -> [AppUpdateRelease] {
        let delegate = AppcastXMLParserDelegate()
        let parser = XMLParser(data: data)
        parser.shouldProcessNamespaces = false
        parser.shouldResolveExternalEntities = false
        parser.delegate = delegate
        guard parser.parse() else {
            let reason = parser.parserError?.localizedDescription ?? "Invalid XML."
            throw AppUpdateError.malformedXML(reason)
        }
        return delegate.releases
    }

    /// Returns the newest valid release strictly newer than `currentBuild`, or `nil` if up to date.
    static func latestRelease(in data: Data, currentBuild: String) throws -> AppUpdateRelease? {
        let releases = try parseAppcast(data: data)
        var best: AppUpdateRelease?
        for release in releases {
            guard isNewerBuild(release.buildVersion, than: currentBuild) else { continue }
            if let currentBest = best {
                if isNewerBuild(release.buildVersion, than: currentBest.buildVersion) {
                    best = release
                }
            } else {
                best = release
            }
        }
        return best
    }

    /// Compares dot-separated numeric build strings (e.g. "2026122702" > "2026122701", "1.2.10" > "1.2.2").
    static func isNewerBuild(_ candidate: String, than current: String) -> Bool {
        guard let candidateParts = parseNumericVersion(candidate),
              let currentParts = parseNumericVersion(current) else {
            return false
        }
        let maxCount = max(candidateParts.count, currentParts.count)
        for index in 0..<maxCount {
            let c = index < candidateParts.count ? candidateParts[index] : 0
            let cur = index < currentParts.count ? currentParts[index] : 0
            if c != cur { return c > cur }
        }
        return false
    }

    private static func parseNumericVersion(_ raw: String) -> [UInt64]? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let pieces = trimmed.split(separator: ".", omittingEmptySubsequences: false)
        guard !pieces.isEmpty else { return nil }
        var values: [UInt64] = []
        values.reserveCapacity(pieces.count)
        for piece in pieces {
            guard !piece.isEmpty, piece.allSatisfy({ $0.isASCII && $0.isNumber }), let num = UInt64(piece) else {
                return nil
            }
            values.append(num)
        }
        return values
    }

    /// Strictly allows public HTTPS URLs only — rejects http, credentials, localhost, `.local`, and private/reserved IPs.
    static func validateHTTPSURL(_ raw: String) -> URL? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        guard trimmed.rangeOfCharacter(from: .whitespacesAndNewlines) == nil,
              trimmed.rangeOfCharacter(from: .controlCharacters) == nil else {
            return nil
        }
        guard let components = URLComponents(string: trimmed),
              let scheme = components.scheme?.lowercased(),
              scheme == "https",
              components.user == nil,
              components.password == nil,
              let rawHost = components.host,
              !rawHost.isEmpty else {
            return nil
        }

        // Also reject an explicit empty credential prefix like `https://@host` or `https://user:@host`.
        if let schemeRange = trimmed.range(of: "://") {
            let afterScheme = trimmed[schemeRange.upperBound...]
            let authorityEnd = afterScheme.firstIndex(where: { $0 == "/" || $0 == "?" || $0 == "#" }) ?? afterScheme.endIndex
            let authority = afterScheme[..<authorityEnd]
            if authority.contains("@") {
                return nil
            }
        }

        var host = rawHost.lowercased()
        if host.hasPrefix("[") && host.hasSuffix("]") {
            host = String(host.dropFirst().dropLast())
        }
        while host.hasSuffix(".") {
            host.removeLast()
        }
        guard !host.isEmpty else { return nil }

        // Reject localhost and link-local mDNS names.
        if host == "localhost"
            || host == "localhost.localdomain"
            || host.hasSuffix(".localhost")
            || host.hasSuffix(".local") {
            return nil
        }

        // Reject non-canonical numeric IPv4 literals (e.g., decimal, octal, hex forms).
        if isNonCanonicalNumericIPv4(host) {
            return nil
        }

        // Reject disallowed IPv4 addresses.
        var v4 = in_addr()
        if inet_pton(AF_INET, host, &v4) == 1 {
            let ip = UInt32(bigEndian: v4.s_addr)
            if isDisallowedIPv4(ip) {
                return nil
            }
        }

        // Reject disallowed IPv6 addresses (including IPv4-mapped IPv6).
        var v6 = in6_addr()
        if inet_pton(AF_INET6, host, &v6) == 1 {
            if isDisallowedIPv6(v6) {
                return nil
            }
        }

        return components.url
    }

    static func validateSHA256(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard trimmed.count == 64, trimmed.allSatisfy({
            ($0 >= "0" && $0 <= "9") || ($0 >= "a" && $0 <= "f")
        }) else {
            return nil
        }
        return trimmed
    }

    private static func isNonCanonicalNumericIPv4(_ host: String) -> Bool {
        let labels = host.split(separator: ".", omittingEmptySubsequences: false)
        guard !labels.isEmpty, labels.count <= 4 else { return false }
        let allNumericLike = labels.allSatisfy { label in
            guard !label.isEmpty else { return false }
            if label.hasPrefix("0x") || label.hasPrefix("0X") {
                return label.count > 2 && label.dropFirst(2).allSatisfy(\.isHexDigit)
            }
            return label.allSatisfy({ $0.isASCII && $0.isNumber })
        }
        guard allNumericLike else { return false }
        if labels.count != 4 { return true }
        for label in labels {
            if label.hasPrefix("0x") || label.hasPrefix("0X") { return true }
            if label.count > 1 && label.hasPrefix("0") { return true }
        }
        return false
    }

    private static func isDisallowedIPv4(_ ip: UInt32) -> Bool {
        let b0 = (ip >> 24) & 0xFF
        let b1 = (ip >> 16) & 0xFF
        if b0 == 0 { return true }                                // 0.0.0.0/8 unspecified
        if b0 == 10 { return true }                               // 10.0.0.0/8 RFC1918
        if b0 == 100 && (64...127).contains(b1) { return true }   // 100.64.0.0/10 CGNAT
        if b0 == 127 { return true }                              // 127.0.0.0/8 loopback
        if b0 == 169 && b1 == 254 { return true }                 // 169.254.0.0/16 link-local
        if b0 == 172 && (16...31).contains(b1) { return true }    // 172.16.0.0/12 RFC1918
        if b0 == 192 && b1 == 168 { return true }                 // 192.168.0.0/16 RFC1918
        if b0 >= 224 { return true }                              // multicast & reserved
        return false
    }

    private static func isDisallowedIPv6(_ addr: in6_addr) -> Bool {
        let bytes = withUnsafeBytes(of: addr) { Array($0) }
        guard bytes.count == 16 else { return true }
        // :: unspecified
        if bytes.allSatisfy({ $0 == 0 }) { return true }
        // ::1 loopback
        if bytes[0..<15].allSatisfy({ $0 == 0 }) && bytes[15] == 1 { return true }
        // ::ffff:0:0/96 IPv4-mapped IPv6
        if bytes[0..<10].allSatisfy({ $0 == 0 }) && bytes[10] == 0xFF && bytes[11] == 0xFF {
            let v4 = (UInt32(bytes[12]) << 24)
                | (UInt32(bytes[13]) << 16)
                | (UInt32(bytes[14]) << 8)
                | UInt32(bytes[15])
            return isDisallowedIPv4(v4)
        }
        // fc00::/7 unique local
        if (bytes[0] & 0xFE) == 0xFC { return true }
        // fe80::/10 link-local
        if bytes[0] == 0xFE && (bytes[1] & 0xC0) == 0x80 { return true }
        // ff00::/8 multicast
        if bytes[0] == 0xFF { return true }
        return false
    }
}

private final class AppcastXMLParserDelegate: NSObject, XMLParserDelegate {
    private(set) var releases: [AppUpdateRelease] = []

    private var inItem = false
    private var currentElement = ""
    private var textBuffer = ""

    private var itemTitle: String?
    private var itemShortVersion: String?
    private var itemBuildVersion: String?
    private var itemEnclosureURL: String?
    private var itemSHA256: String?
    private var itemSHA256Invalid = false
    private var itemReleaseNotesURL: String?

    func parser(
        _ parser: XMLParser,
        didStartElement elementName: String,
        namespaceURI: String?,
        qualifiedName qName: String?,
        attributes attributeDict: [String: String] = [:]
    ) {
        let lower = elementName.lowercased()
        currentElement = lower
        textBuffer = ""

        if lower == "item" {
            inItem = true
            itemTitle = nil
            itemShortVersion = nil
            itemBuildVersion = nil
            itemEnclosureURL = nil
            itemSHA256 = nil
            itemSHA256Invalid = false
            itemReleaseNotesURL = nil
            return
        }

        guard inItem else { return }

        if lower == "enclosure" {
            if let url = attributeDict.first(where: { $0.key.lowercased() == "url" })?.value {
                itemEnclosureURL = url
            }
            if let ver = attributeDict.first(where: {
                let k = $0.key.lowercased()
                return k == "sparkle:version" || k == "version"
            })?.value, !ver.isEmpty {
                itemBuildVersion = ver
            }
            if let shortVer = attributeDict.first(where: {
                let k = $0.key.lowercased()
                return k == "sparkle:shortversionstring" || k == "shortversionstring"
            })?.value, !shortVer.isEmpty {
                itemShortVersion = shortVer
            }
            if let rawSHA = attributeDict.first(where: {
                let k = $0.key.lowercased()
                return k == "sparkle:sha256" || k == "sha256"
            })?.value {
                let trimmed = rawSHA.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty {
                    if let valid = AppUpdateChecker.validateSHA256(trimmed) {
                        itemSHA256 = valid
                    } else {
                        itemSHA256Invalid = true
                    }
                }
            }
        }
    }

    func parser(_ parser: XMLParser, foundCharacters string: String) {
        guard inItem else { return }
        switch currentElement {
        case "title", "sparkle:version", "version",
             "sparkle:shortversionstring", "shortversionstring",
             "sparkle:releasenoteslink", "releasenoteslink":
            textBuffer.append(string)
        default:
            break
        }
    }

    func parser(
        _ parser: XMLParser,
        didEndElement elementName: String,
        namespaceURI: String?,
        qualifiedName qName: String?
    ) {
        let lower = elementName.lowercased()
        guard inItem else {
            currentElement = ""
            textBuffer = ""
            return
        }

        let trimmed = textBuffer.trimmingCharacters(in: .whitespacesAndNewlines)
        switch lower {
        case "title":
            if !trimmed.isEmpty { itemTitle = trimmed }
        case "sparkle:version", "version":
            if !trimmed.isEmpty { itemBuildVersion = trimmed }
        case "sparkle:shortversionstring", "shortversionstring":
            if !trimmed.isEmpty { itemShortVersion = trimmed }
        case "sparkle:releasenoteslink", "releasenoteslink":
            if !trimmed.isEmpty { itemReleaseNotesURL = trimmed }
        case "item":
            finalizeItem()
            inItem = false
        default:
            break
        }

        currentElement = ""
        textBuffer = ""
    }

    private func finalizeItem() {
        guard !itemSHA256Invalid,
              let rawURL = itemEnclosureURL,
              let url = AppUpdateChecker.validateHTTPSURL(rawURL),
              let build = itemBuildVersion?.trimmingCharacters(in: .whitespacesAndNewlines),
              !build.isEmpty else {
            return
        }
        let short = (itemShortVersion?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap {
            $0.isEmpty ? nil : $0
        } ?? build
        let notesURL = itemReleaseNotesURL.flatMap(AppUpdateChecker.validateHTTPSURL)
        releases.append(
            AppUpdateRelease(
                shortVersion: short,
                buildVersion: build,
                downloadURL: url,
                sha256: itemSHA256,
                releaseNotesURL: notesURL,
                title: itemTitle
            )
        )
    }
}
