// swift-tools-version: 5.10
import PackageDescription

let package = Package(
    name: "EngramMenuBar",
    platforms: [
        .macOS(.v14),
    ],
    products: [
        .executable(name: "EngramMenuBar", targets: ["EngramMenuBar"]),
    ],
    targets: [
        .executableTarget(
            name: "EngramMenuBar",
            path: "Sources"
        ),
        .testTarget(
            name: "EngramMenuBarTests",
            dependencies: ["EngramMenuBar"]
        ),
    ]
)
