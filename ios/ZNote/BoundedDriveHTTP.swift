import Foundation

/// Google Drive requests never forward credentials through redirects.
/// The serial delegate queue enforces a byte limit for each response.
final class BoundedDriveHTTP: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    // Task cancellation can arrive from a different executor before run creates the URLSessionTask.
    // All remaining transfer state belongs to the single serial URLSession delegate queue after start.
    private let taskLock = NSLock()
    private var cancellationRequested = false
    private var session: URLSession?
    private var task: URLSessionTask?
    private var continuation: CheckedContinuation<(Data, HTTPURLResponse), Error>?
    private var response: HTTPURLResponse?
    private var output: FileHandle?
    private var data = Data()
    private var total = 0
    private var limit = 0
    private var failure: Error?

    func run(_ request: URLRequest, limit: Int, outputFile: URL?) async throws -> (Data, HTTPURLResponse) {
        self.limit = limit
        if let file = outputFile {
            let handle = try FileHandle(forWritingTo: file)
            do { try handle.truncate(atOffset: 0); output = handle }
            catch { try? handle.close(); throw error }
        }
        return try await withTaskCancellationHandler(operation: {
            try await withCheckedThrowingContinuation { continuation in
                self.continuation = continuation
                let config = URLSessionConfiguration.ephemeral
                config.urlCache = nil; config.httpCookieStorage = nil; config.httpShouldSetCookies = false
                config.urlCredentialStorage = nil
                config.timeoutIntervalForRequest = 45; config.timeoutIntervalForResource = 180
                let queue = OperationQueue(); queue.maxConcurrentOperationCount = 1
                let session = URLSession(configuration: config, delegate: self, delegateQueue: queue)
                self.session = session
                let task = session.dataTask(with: request)
                taskLock.lock(); self.task = task; let cancelled = cancellationRequested; taskLock.unlock()
                if cancelled { task.cancel() }
                task.resume()
            }
        }, onCancel: { self.cancel() })
    }
    func cancel() {
        taskLock.lock(); cancellationRequested = true; let current = task; taskLock.unlock()
        current?.cancel()
    }
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        guard let http = response as? HTTPURLResponse else { failure = URLError(.badServerResponse); completionHandler(.cancel); return }
        self.response = http
        // Redirect/error bodies are irrelevant. Still bound them independently from a zero-byte file.
        if !(200...299).contains(http.statusCode) { limit = min(1_048_576, max(limit, 16_384)) }
        if response.expectedContentLength > Int64(limit) { failure = URLError(.dataLengthExceedsMaximum); completionHandler(.cancel) }
        else { completionHandler(.allow) }
    }
    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive chunk: Data) {
        guard chunk.count <= limit - total else { failure = URLError(.dataLengthExceedsMaximum); dataTask.cancel(); return }
        total += chunk.count
        do {
            if let output { try output.write(contentsOf: chunk) } else { data.append(chunk) }
        } catch { failure = error; dataTask.cancel() }
    }
    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        do { try output?.synchronize(); try output?.close() } catch { if failure == nil { failure = error } }
        output = nil
        let done = continuation; continuation = nil
        if let issue = failure ?? error { done?.resume(throwing: issue) }
        else if let response { done?.resume(returning: (data, response)) }
        else { done?.resume(throwing: URLError(.badServerResponse)) }
        taskLock.lock(); self.task = nil; taskLock.unlock()
        self.session = nil; session.finishTasksAndInvalidate()
    }
}
