// Single-writer macOS SQLite primitive. SQL selection, boundaries of
// transactions, authorization and schema compatibility belong to Rattle.
import Foundation
import SQLite3
import Darwin

private let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
private var active: Database?

private final class Database {
    let db: OpaquePointer
    private var statements = [String: OpaquePointer]()

    init(_ file: String, readOnly: Bool) throws {
        try checkPath(file)
        var raw: OpaquePointer?
        let flags =
            (readOnly ? SQLITE_OPEN_READONLY : (SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE)) | SQLITE_OPEN_NOFOLLOW
        let rc = sqlite3_open_v2(file, &raw, flags, nil)
        guard rc == SQLITE_OK, let raw = raw else {
            if let raw = raw { sqlite3_close_v2(raw) }
            throw Failure("无法打开数据库：\(file) (SQLite \(rc))")
        }
        db = raw
        sqlite3_busy_timeout(db, 3000)
        sqlite3_limit(db, SQLITE_LIMIT_LENGTH, 16 * 1024 * 1024)
        try exec("PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON;")
    }
    deinit {
        for p in statements.values { sqlite3_finalize(p) }
        sqlite3_close_v2(db)
    }
    func check(_ code: Int32) throws {
        guard code == SQLITE_OK else {
            let message = String(cString: sqlite3_errmsg(db))
            throw Failure("SQLite \(code)：\(message)", code == SQLITE_BUSY || code == SQLITE_LOCKED ? 503 : 500)
        }
    }
    func exec(_ sql: String) throws { try check(sqlite3_exec(db, sql, nil, nil, nil)) }

    private func prepared(_ sql: String) throws -> (OpaquePointer, Bool) {
        if let cached = statements[sql] { return (cached, true) }
        var statement: OpaquePointer?
        try check(sqlite3_prepare_v2(db, sql, -1, &statement, nil))
        guard let p = statement else { throw Failure("空 SQL") }
        let cache = statements.count < 192
        if cache { statements[sql] = p }
        return (p, cache)
    }

    func run(_ sql: String, _ args: [Any]) throws -> Map {
        let (p, cached) = try prepared(sql)
        defer {
            if cached { sqlite3_reset(p); sqlite3_clear_bindings(p) } else { sqlite3_finalize(p) }
        }
        guard args.count == sqlite3_bind_parameter_count(p) else { throw Failure("SQL 参数数量不匹配") }
        for (i, value) in args.enumerated() {
            let j = Int32(i + 1)
            if value is NSNull {
                try check(sqlite3_bind_null(p, j))
            } else if let s = value as? String {
                let n = Int32(s.utf8.count)
                try check(s.withCString { sqlite3_bind_text(p, j, $0, n, transient) })
            } else if let n = value as? NSNumber {
                try check(sqlite3_bind_int64(p, j, n.int64Value))
            } else {
                throw Failure("不支持的 SQL 参数")
            }
        }
        let count = sqlite3_column_count(p)
        let names = (0..<count).map { String(cString: sqlite3_column_name(p, $0)) }
        var rows = [Map]()
        var size = 0
        while true {
            let rc = sqlite3_step(p)
            if rc == SQLITE_DONE { break }
            guard rc == SQLITE_ROW else { try check(rc); throw Failure("SQLite 未完成查询") }
            var row = Map()
            size += 16 + names.count * 24
            for i in 0..<count {
                let name = names[Int(i)]
                switch sqlite3_column_type(p, i) {
                case SQLITE_NULL: row[name] = NSNull()
                case SQLITE_INTEGER: row[name] = sqlite3_column_int64(p, i)
                case SQLITE_FLOAT: row[name] = sqlite3_column_double(p, i)
                case SQLITE_TEXT:
                    let n = Int(sqlite3_column_bytes(p, i))
                    guard let bytes = sqlite3_column_text(p, i),
                        let s = String(bytes: UnsafeBufferPointer(start: bytes, count: n), encoding: .utf8)
                    else { throw Failure("数据库包含无效 UTF-8") }
                    size += n
                    row[name] = s
                default: throw Failure("不支持的 SQL 字段")
                }
            }
            guard size <= 32 * 1024 * 1024 else { throw Failure("查询结果太大，请分页查询") }
            rows.append(row)
        }
        return ["rows": rows, "changes": Int(sqlite3_changes(db))]
    }

    func snapshot(_ dest: String) throws -> Bool {
        try checkPath(dest)
        try makeDir((dest as NSString).deletingLastPathComponent)
        let stage = dest + ".partial-" + UUID().uuidString.lowercased()
        let fd = open(stage, O_CREAT | O_WRONLY | O_EXCL | O_CLOEXEC, 0o600)
        guard fd >= 0 else { throw Failure("无法创建临时备份") }
        close(fd)
        defer {
            for ext in ["", "-wal", "-shm", "-journal"] { unlink(stage + ext) }
        }
        do {
            let copy = try Database(stage, readOnly: false)
            guard let transfer = sqlite3_backup_init(copy.db, "main", db, "main") else {
                throw Failure("数据库备份初始化失败")
            }
            let rc = sqlite3_backup_step(transfer, -1)
            try copy.check(sqlite3_backup_finish(transfer))
            guard rc == SQLITE_DONE else { throw Failure("数据库备份未完成，保留之前的备份") }
            // A standalone backup must not require absent WAL/SHM sidecars
            // when opened read-only (notably on the system macOS SQLite).
            try copy.exec("PRAGMA journal_mode=DELETE")
            let rows = try copy.run("PRAGMA quick_check", [])["rows"] as? [Map]
            guard rows?.count == 1, rows?.first?.s("quick_check") == "ok" else { throw Failure("备份未通过完整性检查") }
        }
        if renamex_np(stage, dest, UInt32(RENAME_EXCL)) == 0 { return true }
        if errno == EEXIST { return false }
        throw Failure("无法提交数据库备份")
    }
}

func database(_ op: String, _ d: Map) throws -> Any {
    if op == "dbOpen" {
        guard active == nil else { throw Failure("已有打开的数据库") }
        _ = umask(0o077)
        active = try Database(d.s("path"), readOnly: d.b("readOnly"))
        return NSNull()
    }
    if op == "dbClose" { active = nil; return NSNull() }
    guard let current = active else { throw Failure("数据库尚未打开") }
    switch op {
    case "dbExec": try current.exec(d.s("sql")); return NSNull()
    case "dbRun": return try current.run(d.s("sql"), d["args"] as? [Any] ?? [])
    case "dbSnapshot": return try current.snapshot(d.s("dest"))
    default: throw Failure("未知的数据库操作")
    }
}
