// swift-tools-version:5.9
// Dumps Pulse's demo dataset and the original Swift engines' results as JSON,
// so test/pulse-reference.test.ts can compare the TypeScript port number by number.
// Copied next to Pulse's Core/ by .github/workflows/pulse-reference.yml.
import PackageDescription

let package = Package(
    name: "PulseReference",
    platforms: [.macOS(.v14)],
    dependencies: [.package(path: "../Core")],
    targets: [
        .executableTarget(
            name: "pulse-reference",
            dependencies: [.product(name: "PulseCore", package: "Core")]
        ),
    ]
)
