// Adapt the protocol's Ed25519 PEM files to CryptoKit. The key material and
// signatures are generated and checked exclusively by the system framework.
import Foundation
import CryptoKit

private let pkcs8 = Data([
    0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20
])
private let spki = Data([0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00])

func pemData(_ pem: String, _ name: String) -> Data? {
    let lines = pem.split(whereSeparator: \.isNewline)
    guard lines.count > 2, lines.first == "-----BEGIN \(name)-----", lines.last == "-----END \(name)-----"
    else { return nil }
    return Data(base64Encoded: lines.dropFirst().dropLast().joined())
}

private func pem(_ raw: Data, _ name: String) -> String {
    let base64 = raw.base64EncodedString(options: [.lineLength64Characters, .endLineWithLineFeed])
    return "-----BEGIN \(name)-----\n\(base64)\n-----END \(name)-----\n"
}

private func key(_ pem: String, _ name: String, _ prefix: Data) -> Data? {
    guard let data = pemData(pem, name), data.count == prefix.count + 32, data.starts(with: prefix) else {
        return nil
    }
    return Data(data.dropFirst(prefix.count))
}

func signing(_ op: String, _ d: Map) throws -> Any {
    let bytes = Data(d.s("text").utf8)
    switch op {
    case "keys":
        let k = Curve25519.Signing.PrivateKey()
        return [
            "privateKey": pem(pkcs8 + k.rawRepresentation, "PRIVATE KEY"),
            "publicKey": pem(spki + k.publicKey.rawRepresentation, "PUBLIC KEY")
        ]
    case "sha": return SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
    case "sign":
        guard let data = key(d.s("key"), "PRIVATE KEY", pkcs8),
            let k = try? Curve25519.Signing.PrivateKey(rawRepresentation: data)
        else { throw Failure("本机设备私钥无效，请检查身份文件。", 401) }
        return try k.signature(for: bytes).base64EncodedString()
    case "verify", "publicKey":
        guard let data = key(d.s("key"), "PUBLIC KEY", spki),
            let k = try? Curve25519.Signing.PublicKey(rawRepresentation: data)
        else { return false }
        if op == "publicKey" { return true }
        guard let signature = Data(base64Encoded: d.s("signature")),
            signature.base64EncodedString() == d.s("signature")
        else { return false }
        return k.isValidSignature(signature, for: bytes)
    default: throw Failure("未知系统签名操作")
    }
}
