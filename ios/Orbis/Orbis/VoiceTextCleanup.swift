import Foundation

enum VoiceTextCleanupRules {
    static func clean(_ input: String) -> String {
        let cleaned = input
            .replacingOccurrences(of: #"(?:^|(?<=[，,。！？；;：:\s]))(?:呃+|嗯+|唔+)(?:[，,、][ \t]*|[ \t]+|$)"#, with: "", options: .regularExpression)
            .replacingOccurrences(of: #"(?<![\p{L}\p{N}_])(?:um+|uh+|erm+|hmm+)(?:[,，][ \t]*|[ \t]+|$)"#, with: "", options: [.regularExpression, .caseInsensitive])
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return cleaned.isEmpty ? input : cleaned
    }
}
