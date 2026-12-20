// HTTP/1.1 transport for the two v2 clients. One bounded, length-delimited
// request per connection; callbacks own network state, never the database.
import Foundation
import Network
import Security
import Darwin

private let maxBody = 1024 * 1024
private let maxHeader = 16384
private let endOfHeaders = Data([13, 10, 13, 10])

private func tlsParameters(_ d: Map) throws -> NWParameters {
    if d.s("cert").isEmpty && d.s("key").isEmpty { return .tcp }
    let blocks = d.s("cert").components(separatedBy: "-----END CERTIFICATE-----")
    let chain = try blocks.dropLast().map { block -> SecCertificate in
        guard let data = pemData(block + "-----END CERTIFICATE-----", "CERTIFICATE"),
            let cert = SecCertificateCreateWithData(nil, data as CFData)
        else { throw Failure("无法解析 PEM 证书链") }
        return cert
    }
    guard let leaf = chain.first else { throw Failure("需要 PEM 证书") }
    var format = SecExternalFormat.formatUnknown
    var type = SecExternalItemType.itemTypePrivateKey
    var output: CFArray?
    // A nil destination is an in-memory import. Never install a key/certificate.
    let rc = SecItemImport(Data(d.s("key").utf8) as CFData, nil, &format, &type, [], nil, nil, &output)
    guard rc == errSecSuccess, let entries = output as? [AnyObject], entries.count == 1,
        CFGetTypeID(entries[0]) == SecKeyGetTypeID()
    else { throw Failure("无法读取未加密的 PEM 服务器私钥（Security \(rc)）") }
    let key = entries[0] as! SecKey
    guard let identity = SecIdentityCreate(nil, leaf, key),
        let credentials = sec_identity_create_with_certificates(identity, Array(chain.dropFirst()) as CFArray)
    else { throw Failure("证书与私钥不匹配") }
    let tls = NWProtocolTLS.Options()
    sec_protocol_options_set_local_identity(tls.securityProtocolOptions, credentials)
    sec_protocol_options_set_min_tls_protocol_version(tls.securityProtocolOptions, .TLSv12)
    sec_protocol_options_add_tls_application_protocol(tls.securityProtocolOptions, "http/1.1")
    return NWParameters(tls: tls, tcp: NWProtocolTCP.Options())
}

private struct RequestHead {
    let method: String
    let target: String
    let headers: [String: String]
    let length: Int

    init(_ data: Data) throws {
        guard data.count <= maxHeader, let text = String(data: data, encoding: .ascii) else {
            throw Failure("请求头无效", 400)
        }
        let lines = text.components(separatedBy: "\r\n")
        let parts = lines[0].split(separator: " ", omittingEmptySubsequences: false)
        guard parts.count == 3, ["GET", "POST"].contains(parts[0]), parts[1].hasPrefix("/"),
            !parts[1].hasPrefix("//"), !parts[1].contains("#"), parts[1].utf8.allSatisfy({ $0 > 32 && $0 < 127 }),
            parts[2] == "HTTP/1.1" || parts[2] == "HTTP/1.0"
        else { throw Failure("请求行无效", 400) }
        method = String(parts[0]); target = String(parts[1])
        var h = [String: String]()
        for row in lines.dropFirst() {
            guard let sep = row.firstIndex(of: ":") else { throw Failure("请求头格式无效", 400) }
            let key = row[..<sep].lowercased()
            let val = row[row.index(after: sep)...].trimmingCharacters(in: .whitespaces)
            guard !key.isEmpty,
                key.utf8.allSatisfy({ (97...122).contains($0) || (48...57).contains($0) || $0 == 45 || $0 == 95 }),
                val.utf8.allSatisfy({ $0 >= 32 && $0 < 127 }), h[key] == nil
            else { throw Failure("请求头格式无效", 400) }
            h[key] = val
        }
        guard h["transfer-encoding"] == nil, h["content-encoding"] == nil, h["expect"] == nil,
            let host = h["host"], !host.isEmpty
        else { throw Failure("只接受带 Host 的定长请求", 400) }
        let size = h["content-length"] ?? "0"
        guard !size.isEmpty, size.utf8.allSatisfy({ (48...57).contains($0) }), let n = Int(size), n >= 0,
            method == "POST" || n == 0
        else { throw Failure("请求长度无效", 400) }
        if n > maxBody { throw Failure("请求体太大", 413) }
        length = n; headers = h
    }
}

private final class Peer {
    let id: Int
    let connection: NWConnection
    var buffer = Data()
    var header: RequestHead?
    var submitted = false
    var writing = false
    init(_ id: Int, _ connection: NWConnection) { self.id = id; self.connection = connection }
}

private final class Listener: @unchecked Sendable {
    let queue = DispatchQueue(label: "teamlink.connections")
    private let accept: NWListener
    private let available = DispatchSemaphore(value: 0)
    private let ready = DispatchSemaphore(value: 0)
    private let idle = DispatchGroup()
    private var error: Failure?
    private var peers = [Int: Peer]()
    private var requests = [Map]()
    private var last = 0
    private var stopping = false
    private var signals = [DispatchSourceSignal]()

    init(_ d: Map) throws {
        let settings = try tlsParameters(d)
        let host = NWEndpoint.Host(d.s("host"))
        guard let port = NWEndpoint.Port(rawValue: UInt16(d.n("port"))) else { throw Failure("端口无效") }
        settings.allowLocalEndpointReuse = true
        settings.requiredLocalEndpoint = .hostPort(host: host, port: port)
        // The local endpoint already carries the port. Supplying it a
        // second time to NWListener returns EINVAL on nonzero ports.
        accept = try NWListener(using: settings)
    }

    func listen() throws -> Int {
        accept.stateUpdateHandler = { [weak self] state in
            guard let self = self else { return }
            switch state {
            case .ready: self.ready.signal()
            case .failed(let err):
                self.error = Failure("监听失败（\(err)）"); self.ready.signal(); self.stop()
            default: break
            }
        }
        accept.newConnectionHandler = { [weak self] conn in self?.add(conn) }
        for sig in [SIGINT, SIGTERM] {
            signal(sig, SIG_IGN)
            let handle = DispatchSource.makeSignalSource(signal: sig, queue: queue)
            handle.setEventHandler { [weak self] in self?.stop() }
            handle.resume()
            signals.append(handle)
        }
        accept.start(queue: queue)
        guard ready.wait(timeout: .now() + 8) == .success else {
            queue.sync { self.stop() }
            throw Failure("监听超时，检查主机和端口")
        }
        return try queue.sync {
            if let e = error { throw e }
            guard let port = accept.port else { throw Failure("端口未分配") }
            return Int(port.rawValue)
        }
    }

    private func add(_ conn: NWConnection) {
        guard peers.count < 64, !stopping else { conn.cancel(); return }
        last += 1
        let peer = Peer(last, conn)
        peers[peer.id] = peer
        idle.enter()
        conn.stateUpdateHandler = { [weak self, weak peer] state in
            guard let self = self, let peer = peer else { return }
            switch state {
            case .failed, .cancelled: self.close(peer)
            default: break
            }
        }
        conn.start(queue: queue)
        queue.asyncAfter(deadline: .now() + 12) { [weak self, weak peer] in
            if let peer = peer, !peer.submitted { self?.close(peer) }
        }
        receive(peer)
    }

    private func close(_ peer: Peer) {
        if peers.removeValue(forKey: peer.id) != nil {
            peer.connection.cancel()
            idle.leave()
        }
    }

    private func receive(_ peer: Peer) {
        peer.connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) {
            [weak self, weak peer] data, _, end, error in
            guard let self = self, let peer = peer else { return }
            if error != nil { self.close(peer); return }
            if let data = data { peer.buffer.append(data) }
            do {
                if peer.header == nil {
                    if let marker = peer.buffer.range(of: endOfHeaders) {
                        peer.header = try RequestHead(Data(peer.buffer[..<marker.lowerBound]))
                        peer.buffer.removeSubrange(..<marker.upperBound)
                    } else if peer.buffer.count > maxHeader {
                        throw Failure("请求头过大", 400)
                    }
                }
                if let h = peer.header, peer.buffer.count >= h.length {
                    guard peer.buffer.count == h.length, let body = String(data: peer.buffer, encoding: .utf8)
                    else {
                        throw Failure("请求体长度或编码无效", 400)
                    }
                    guard self.requests.count < 64 else { throw Failure("暂时繁忙", 503) }
                    peer.submitted = true
                    peer.buffer = Data()
                    self.requests.append([
                        "id": peer.id, "method": h.method, "path": h.target, "headers": h.headers, "body": body
                    ])
                    self.available.signal()
                } else if end {
                    self.close(peer)
                } else {
                    self.receive(peer)
                }
            } catch let e as Failure {
                let json = (try? JSONSerialization.data(withJSONObject: ["error": e.message])) ?? Data()
                self.send(peer, status: e.status, body: json)
            } catch { self.close(peer) }
        }
    }

    private func send(_ peer: Peer, status: Int, body: Data) {
        guard !peer.writing else { return }
        peer.writing = true
        let reason =
            HTTPURLResponse.localizedString(forStatusCode: status).unicodeScalars.allSatisfy(\.isASCII)
            ? HTTPURLResponse.localizedString(forStatusCode: status) : "Response"
        let head =
            "HTTP/1.1 \(status) \(reason)\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: \(body.count)\r\nX-Teamlink-Protocol: 2\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n"
        peer.connection.send(
            content: Data(head.utf8) + body, contentContext: .finalMessage, isComplete: true,
            completion: .contentProcessed { [weak self, weak peer] _ in
                if let peer = peer { self?.close(peer) }
            })
        queue.asyncAfter(deadline: .now() + 15) { [weak self, weak peer] in
            if let peer = peer { self?.close(peer) }
        }
    }

    func reply(_ d: Map) {
        queue.async {
            if let p = self.peers[d.n("id")] { self.send(p, status: d.n("status"), body: Data(d.s("text").utf8)) }
        }
    }

    func next() throws -> Any {
        guard available.wait(timeout: .now() + 10) == .success else { return ["idle": true] }
        return try queue.sync {
            if let e = error { throw e }
            if !requests.isEmpty { return requests.removeFirst() }
            return ["stop": stopping]
        }
    }
    private func stop() {
        if stopping { return }
        stopping = true
        accept.cancel()
        for peer in Array(peers.values) where !peer.submitted && !peer.writing { close(peer) }
        available.signal()
    }
    func drain() {
        queue.sync { self.stop() }
        if idle.wait(timeout: .now() + 5) != .success {
            queue.sync { for peer in Array(peers.values) { close(peer) } }
        }
        for source in signals { source.cancel() }
    }
}

private var server: Listener?
func listener(_ op: String, _ d: Map) throws -> Any {
    if op == "listen" {
        let new = try Listener(d)
        let port = try new.listen()
        server = new
        return port
    }
    guard let current = server else { throw Failure("尚未监听") }
    switch op {
    case "next": return try current.next()
    case "reply": current.reply(d)
    case "drain": current.drain(); server = nil
    default: throw Failure("未知的网络操作")
    }
    return NSNull()
}
