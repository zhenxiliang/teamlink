// System primitives only. Worktree, mailbox and identity policy live in Rattle.
import Foundation
import Darwin

private let fm = FileManager.default
private let iso: ISO8601DateFormatter = {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return f
}()

private func safePath(_ path: String) throws -> String {
    guard !path.isEmpty, !path.utf8.contains(0), !path.split(separator: "/").contains("..") else {
        throw Failure("文件路径无效", 400)
    }
    return path
}

func localPath(_ value: String) throws -> String {
    guard !value.isEmpty, !value.utf8.contains(0) else { throw Failure("目录不能为空", 400) }
    return URL(fileURLWithPath: value).standardizedFileURL.resolvingSymlinksInPath().path
}

// A checked-out .team or docs/team-facts may be a symlink. Never follow it.
// /var and /tmp are aliases on macOS, so anchor checks at the canonical root.
func checkPath(_ path: String, directory: Bool = false) throws {
    _ = try safePath(path)
    let dest = URL(fileURLWithPath: path)
    let parent = dest.deletingLastPathComponent()
    guard parent.path == parent.resolvingSymlinksInPath().path else {
        throw Failure("不跟随目录符号链接：\(parent.path)")
    }
    var info = stat()
    if lstat(path, &info) == 0 {
        guard (info.st_mode & S_IFMT) == (directory ? S_IFDIR : S_IFREG) else {
            throw Failure("路径不是普通\(directory ? "目录" : "文件")：\(path)")
        }
    } else if errno != ENOENT {
        throw ioFailure(path)
    }
}

private func ioFailure(_ path: String) -> Failure {
    Failure("无法操作 \(path)：\(String(cString: strerror(errno)))")
}

func makeDir(_ path: String) throws {
    try checkPath(path, directory: true)
    try fm.createDirectory(atPath: path, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
}

private func readLocal(_ path: String, limit: Int) throws -> Any {
    try checkPath(path)
    let fd = open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
    guard fd >= 0 else { if errno == ENOENT { return NSNull() }; throw ioFailure(path) }
    let file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    defer { try? file.close() }
    var info = stat()
    guard fstat(fd, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG, info.st_size <= limit else {
        throw Failure("不是普通文件或文件过大：\(path)")
    }
    let data = try file.read(upToCount: limit + 1) ?? Data()
    guard data.count <= limit, let value = String(data: data, encoding: .utf8) else {
        throw Failure("本地文件不是有效的 UTF-8 或超过上限：\(path)")
    }
    return value
}

private func atomic(_ path: String, _ data: Data, _ mode: Int, exclusive: Bool) throws {
    try checkPath(path)
    var old = stat()
    if lstat(path, &old) == 0 && old.st_nlink > 1 {
        // An atomic replacement would silently split AGENTS.md / CLAUDE.md.
        throw Failure("文件有多个硬链接，未替换：\(path)。请先保留原件并确认共享方式。", 409)
    }
    try makeDir((path as NSString).deletingLastPathComponent)
    let tmp = path + ".tmp-" + UUID().uuidString.lowercased()
    let fd = open(tmp, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0o600)
    guard fd >= 0 else { throw ioFailure(path) }
    let file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    var committed = false
    defer { if !committed { try? file.close(); unlink(tmp) } }
    try file.write(contentsOf: data)
    if mode != 0 { guard fchmod(fd, mode_t(mode & 0o755)) == 0 else { throw ioFailure(path) } }
    try file.synchronize()
    try file.close()
    let result = exclusive ? renamex_np(tmp, path, UInt32(RENAME_EXCL)) : rename(tmp, path)
    guard result == 0 else { throw ioFailure(path) }
    committed = true
}

private func git(_ args: [String], cwd: String) throws -> Any {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/usr/bin/git")
    p.arguments = ["--no-optional-locks"] + args
    if !cwd.isEmpty { p.currentDirectoryURL = URL(fileURLWithPath: cwd) }
    p.environment = ProcessInfo.processInfo.environment.merging(["GIT_TERMINAL_PROMPT": "0"]) { _, new in new }
    let out = Pipe()
    p.standardInput = FileHandle.nullDevice
    p.standardError = FileHandle.nullDevice
    p.standardOutput = out
    // waitUntilExit spins a run loop in polling intervals. Hook invocations
    // are short-lived: wait for the actual termination event instead.
    let done = DispatchSemaphore(value: 0)
    p.terminationHandler = { _ in done.signal() }
    try p.run()
    let response = out.fileHandleForReading.readDataToEndOfFile()
    done.wait()
    guard p.terminationStatus == 0, let text = String(data: response, encoding: .utf8) else { return NSNull() }
    return text.trimmingCharacters(in: .newlines)
}

// Compatible with the existing directory-lock protocol. Never delete a lock
// we don't own, or recover a stale lock while the owner's pid is still alive.
private func acquire(_ path: String, stale: Int) throws -> Any {
    try checkPath(path, directory: true)
    try makeDir((path as NSString).deletingLastPathComponent)
    var info = stat()
    if lstat(path, &info) == 0 {
        let age =
            nowMillis() - Int64(info.st_mtimespec.tv_sec) * 1000 - Int64(info.st_mtimespec.tv_nsec / 1_000_000)
        guard age > stale, let files = try? fm.contentsOfDirectory(atPath: path), files.count <= 1 else {
            return NSNull()
        }
        if let f = files.first {
            let parts = f.split(separator: "-", maxSplits: 2)
            guard parts.count == 3, parts[0] == "owner", let pid = Int32(parts[1]), pid > 0,
                UUID(uuidString: String(parts[2])) != nil, kill(pid, 0) != 0, errno == ESRCH,
                unlink(path + "/" + f) == 0
            else { return NSNull() }
        }
        if rmdir(path) != 0 { return NSNull() }
    }
    let token = "owner-\(getpid())-" + UUID().uuidString.lowercased()
    let temp = path + ".pending-" + token
    guard mkdir(temp, 0o700) == 0 else { throw ioFailure(path) }
    defer { unlink(temp + "/" + token); rmdir(temp) }
    let fd = open(temp + "/" + token, O_EXCL | O_CREAT | O_WRONLY | O_CLOEXEC, 0o600)
    guard fd >= 0 else { throw ioFailure(path) }
    close(fd)
    if renamex_np(temp, path, UInt32(RENAME_EXCL)) == 0 { return token }
    if errno == EEXIST || errno == ENOTEMPTY { return NSNull() }
    throw ioFailure(path)
}

func files(_ op: String, _ d: Map) throws -> Any {
    let path = d.s("path")
    switch op {
    case "alive":
        let pid = d.n("pid")
        return pid < 1 || pid > Int(Int32.max) || kill(pid_t(pid), 0) == 0 || errno != ESRCH
    case "stdinTTY": return isatty(0) != 0
    case "sameFile":
        var a = stat(), b = stat()
        let left = try safePath(path), right = try safePath(d.s("other"))
        return stat(left, &a) == 0 && stat(right, &b) == 0 && a.st_ino == b.st_ino && a.st_dev == b.st_dev
    case "absolute": return try localPath(path)
    case "hostname": return ProcessInfo.processInfo.hostName
    case "git": return try git(d["args"] as? [String] ?? [], cwd: d.s("cwd"))
    case "mkdir": try makeDir(path)
    case "read": return try readLocal(path, limit: d.n("limit") > 0 ? d.n("limit") : 8 * 1024 * 1024)
    case "write": try atomic(path, Data(d.s("text").utf8), d.n("mode"), exclusive: d.b("new"))
    case "list":
        try checkPath(path, directory: true)
        if !fm.fileExists(atPath: path) { return [String]() }
        return try fm.contentsOfDirectory(atPath: path).sorted()
    case "remove":
        try checkPath(path)
        if unlink(path) != 0 && errno != ENOENT { throw ioFailure(path) }
    case "move":
        let dest = d.s("dest")
        try checkPath(path); try checkPath(dest)
        try makeDir((dest as NSString).deletingLastPathComponent)
        guard renamex_np(path, dest, UInt32(RENAME_EXCL)) == 0 else { throw ioFailure(path) }
    case "acquire": return try acquire(path, stale: d.n("stale"))
    case "release":
        let token = d.s("token")
        guard token.hasPrefix("owner-\(getpid())-"), !token.contains("/") else { throw Failure("无效的锁") }
        if unlink(path + "/" + token) == 0 { rmdir(path) }
    case "iso": return iso.string(from: Date(timeIntervalSince1970: Double(d.n("ms")) / 1000))
    case "millis":
        return iso.date(from: d.s("text")).map { Int64(($0.timeIntervalSince1970 * 1000).rounded()) } ?? 0
    case "sleep": Thread.sleep(forTimeInterval: Double(max(0, d.n("ms"))) / 1000)
    case "uuid": return UUID().uuidString.lowercased()
    case "executable":
        guard let url = Bundle.main.executableURL else { throw Failure("找不到当前程序") }
        return url.resolvingSymlinksInPath().path
    default: throw Failure("没有这个系统操作：\(op)")
    }
    return NSNull()
}
