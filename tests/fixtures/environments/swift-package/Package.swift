// swift-tools-version: 5.9
// A macOS-only package for the sandbox's integration test: a library, a SwiftUI app that uses it, and an XCTest suite.
import PackageDescription

let package = Package(
    name: "Multiply",
    platforms: [.macOS(.v14)],
    products: [.library(name: "Multiply", targets: ["Multiply"]), .executable(name: "MultiplyApp", targets: ["MultiplyApp"])],
    targets: [
        .target(name: "Multiply"),
        .executableTarget(name: "MultiplyApp", dependencies: ["Multiply"]),
        .testTarget(name: "MultiplyTests", dependencies: ["Multiply"]),
    ]
)
