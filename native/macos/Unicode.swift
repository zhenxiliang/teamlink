// Foundation supplies Unicode properties, normalization and regex matching.
// Patterns come only from the built-in protocol contract, never from a request.
import Foundation

private var expressions = [String: NSRegularExpression]()
private func compiled(_ p: String) throws -> NSRegularExpression {
    if let known = expressions[p] { return known }
    // The shared contract uses JS word boundaries, which count only ASCII
    // letters, digits and "_". ICU treats Han characters as word characters
    // too, otherwise skipping a URL immediately following Chinese text.
    let boundary = #"(?-i:(?<![A-Za-z0-9_])(?=[A-Za-z0-9_])|(?<=[A-Za-z0-9_])(?![A-Za-z0-9_]))"#
    let compiled = try NSRegularExpression(pattern: p.replacingOccurrences(of: #"\b"#, with: boundary))
    expressions[p] = compiled
    return compiled
}
func unicodeCall(_ op: String, _ d: Map) throws -> Any {
    let text = d.s("text")
    let range = NSRange(text.startIndex..., in: text)
    switch op {
    case "normalize":
        let lines = try compiled(#"\r\n?|\x0b|\x0c|\u0085|\u2028|\u2029"#).stringByReplacingMatches(
            in: text, range: range, withTemplate: "\n")
        let clean = try compiled(#"[\p{Default_Ignorable_Code_Point}\u0080-\u009f]"#).stringByReplacingMatches(
            in: lines, range: NSRange(lines.startIndex..., in: lines), withTemplate: "")
        return ["text": clean, "nfkc": clean.precomposedStringWithCompatibilityMapping]
    case "test":
        return try compiled(d.s("pattern")).firstMatch(in: text, range: range) != nil
    case "patterns":
        let rules = d["rules"] as? [[String]] ?? []
        var hits = [String]()
        for r in rules where r.count == 2 {
            if try compiled(r[0]).firstMatch(in: text, range: range) != nil { hits.append(r[1]) }
        }
        return hits
    case "matches":
        let pattern = try compiled(d.s("pattern"))
        let values = pattern.matches(in: text, range: range).compactMap { m -> String? in
            guard d.n("group") < m.numberOfRanges, let r = Range(m.range(at: d.n("group")), in: text) else {
                return nil
            }
            return String(text[r])
        }
        return [
            "values": values, "rest": pattern.stringByReplacingMatches(in: text, range: range, withTemplate: " ")
        ] as Map
    case "url":
        guard let u = URLComponents(string: text), let host = u.host, !host.isEmpty else { return NSNull() }
        return ["host": host.lowercased(), "user": (u.user ?? "") != "" || (u.password ?? "") != ""] as Map
    default: throw Failure("未知 Unicode 操作")
    }
}
