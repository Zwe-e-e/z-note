import Foundation

struct NativeError: LocalizedError {
    let name: String
    let message: String
    var errorDescription: String? { message }
}
