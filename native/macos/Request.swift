// One bounded request. Ephemeral session: no cookies, disk cache, implicit
// credential storage or forwarded signatures. Never follow redirects.
import Foundation

private let maxResponse = 16 * 1024 * 1024
private final class Receiver: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    let done = DispatchSemaphore(value: 0)
    private var bytes = Data()
    private var tooLarge = false
    var result: Result<Any, Failure> = .failure(Failure("没有收到服务器响应", 0))

    func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        if bytes.count + data.count > maxResponse { tooLarge = true; dataTask.cancel(); return }
        bytes.append(data)
    }
    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        defer { done.signal() }
        if tooLarge { result = .failure(Failure("服务器响应超过 16 MiB", 502)); return }
        if let error = error {
            let code = (error as NSError).code
            result = .failure(Failure("服务器连接失败（URLSession \(code)）", 0)); return
        }
        guard let r = task.response as? HTTPURLResponse, let body = String(data: bytes, encoding: .utf8)
        else { result = .failure(Failure("服务器没有返回有效的 UTF-8 响应", 502)); return }
        result = .success(
            [
                "status": r.statusCode, "text": body,
                "protocol": r.value(forHTTPHeaderField: "x-teamlink-protocol") ?? ""
            ] as Map)
    }
}

func httpRequest(_ d: Map) throws -> Any {
    let base = d.s("server")
    let path = d.s("path")
    guard let u = URLComponents(string: base), ["http", "https"].contains(u.scheme?.lowercased() ?? ""),
        u.user == nil, u.password == nil, !(u.host ?? "").isEmpty, u.path.isEmpty,
        u.query == nil, u.fragment == nil, path.hasPrefix("/"), !path.hasPrefix("//"),
        let url = URL(string: base + path), url.absoluteString.hasSuffix(path)
    else { throw Failure("服务器地址需要包含 http:// 或 https:// 和主机名，不带路径、用户或查询参数。", 400) }
    let ms = min(60000, max(1, d.n("timeout")))
    let config = URLSessionConfiguration.ephemeral
    config.urlCache = nil
    config.httpCookieStorage = nil
    config.httpShouldSetCookies = false
    config.urlCredentialStorage = nil
    config.timeoutIntervalForRequest = Double(ms) / 1000
    config.timeoutIntervalForResource = Double(ms) / 1000
    var req = URLRequest(url: url)
    req.httpMethod = d.s("method")
    req.allHTTPHeaderFields = d["headers"] as? [String: String]
    if req.httpMethod == "POST" { req.httpBody = Data(d.s("body").utf8) }
    let receiver = Receiver()
    let session = URLSession(configuration: config, delegate: receiver, delegateQueue: nil)
    defer { session.invalidateAndCancel() }
    session.dataTask(with: req).resume()
    guard receiver.done.wait(timeout: .now() + .milliseconds(ms)) == .success else {
        throw Failure("服务器连接超时", 0)
    }
    return try receiver.result.get()
}
