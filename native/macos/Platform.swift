// macOS SDK only. No private keys, business data or URLs are logged here.
import Foundation
import CryptoKit
import SQLite3
import Darwin

typealias Map = [String: Any]
struct Failure: Error {
    let status: Int
    let message: String
    init(_ message: String, _ status: Int = 500) { self.message = message; self.status = status }
}

extension Dictionary where Key == String, Value == Any {
    func s(_ key: String) -> String { self[key] as? String ?? "" }
    func n(_ key: String) -> Int { self[key] as? Int ?? 0 }
    func b(_ key: String) -> Bool { self[key] as? Bool ?? false }
}

@_cdecl("tl_now") public func nowMillis() -> Int64 { Int64(Date().timeIntervalSince1970 * 1000) }
@_cdecl("tl_mono") public func monotonic() -> Int64 { Int64(DispatchTime.now().uptimeNanoseconds / 1_000_000) }
@_cdecl("tl_tty") public func interactive() -> Bool { isatty(0) != 0 && isatty(1) != 0 }

private func invoke(_ op: String, _ d: Map) throws -> Any {
    switch op {
    case "selfCheck":
        let key = Curve25519.Signing.PrivateKey()
        let msg = Data("TeamLink".utf8)
        let valid = key.publicKey.isValidSignature(try key.signature(for: msg), for: msg)
        return ["sqlite": String(cString: sqlite3_libversion()), "signature": valid] as Map
    case "keys", "sha", "sign", "verify", "publicKey": return try signing(op, d)
    case "normalize", "test", "patterns", "matches", "url": return try unicodeCall(op, d)
    case "dbOpen", "dbRun", "dbExec", "dbSnapshot", "dbClose": return try database(op, d)
    case "listen", "next", "reply", "drain": return try listener(op, d)
    case "request": return try httpRequest(d)
    default: return try files(op, d)
    }
}

// Synchronous, single-invocation exchange on the Rattle main thread. A
// nonzero length belongs to exactly one copy. Never expose a Swift pointer.
private var result = Data()
@_cdecl("tl_invoke")
public func tlInvoke(_ src: UnsafePointer<UInt8>, _ n: Int) -> Int {
    autoreleasepool {
        result = Data()
        guard n > 0, n <= 64 * 1024 * 1024 else { return 0 }
        var response: Map
        do {
            guard let req = try JSONSerialization.jsonObject(with: Data(bytes: src, count: n)) as? Map else {
                return 0
            }
            response = ["value": try invoke(req.s("op"), req["data"] as? Map ?? [:])]
        } catch let e as Failure {
            response = ["status": e.status, "error": e.message]
        } catch {
            response = ["status": 500, "error": (error as NSError).localizedDescription]
        }
        guard let data = try? JSONSerialization.data(withJSONObject: response, options: [.withoutEscapingSlashes]),
            data.count <= 64 * 1024 * 1024
        else { return 0 }
        result = data
        return data.count
    }
}

@_cdecl("tl_copy")
public func tlCopy(_ buf: UnsafeMutablePointer<UInt8>, _ n: Int) -> Int {
    guard result.count == n else { return 0 }
    result.copyBytes(to: buf, count: n)
    result = Data()
    return n
}
