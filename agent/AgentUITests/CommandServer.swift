import Foundation
import Network

/// A minimal HTTP/1.1 server on 127.0.0.1: one JSON command per POST, one JSON reply.
/// Requests are parsed on a background queue and handed to `handle`, which the test's main thread serves.
final class CommandServer {
    typealias Handler = (_ command: [String: Any]) -> [String: Any]

    private let listener: NWListener
    private let queue = DispatchQueue(label: "virtualdevice.agent.http")
    private let handle: Handler

    init(port: UInt16, handle: @escaping Handler) throws {
        let parameters = NWParameters.tcp
        parameters.allowLocalEndpointReuse = true
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: port)!)
        listener = try NWListener(using: parameters)
        self.handle = handle
    }

    func start() {
        listener.newConnectionHandler = { [weak self] connection in
            guard let self else { return }
            connection.start(queue: self.queue)
            self.receive(connection, buffer: Data())
        }
        listener.start(queue: queue)
    }

    func stop() { listener.cancel() }

    private func receive(_ connection: NWConnection, buffer: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 1 << 20) { [weak self] data, _, isComplete, error in
            guard let self else { return }
            var buffer = buffer
            if let data { buffer.append(data) }
            if let body = Self.completeBody(of: buffer) {
                let command = (try? JSONSerialization.jsonObject(with: body.isEmpty ? Data("{}".utf8) : body)) as? [String: Any] ?? [:]
                self.reply(connection, with: self.handle(command))
            } else if isComplete || error != nil {
                connection.cancel()
            } else {
                self.receive(connection, buffer: buffer)
            }
        }
    }

    /// The request body once the headers and Content-Length bytes have all arrived, otherwise nil.
    private static func completeBody(of buffer: Data) -> Data? {
        guard let headerEnd = buffer.range(of: Data("\r\n\r\n".utf8)) else { return nil }
        let headers = String(decoding: buffer[..<headerEnd.lowerBound], as: UTF8.self)
        var length = 0
        for line in headers.split(separator: "\r\n") where line.lowercased().hasPrefix("content-length:") {
            length = Int(line.dropFirst("content-length:".count).trimmingCharacters(in: .whitespaces)) ?? 0
        }
        let body = buffer[headerEnd.upperBound...]
        return body.count >= length ? Data(body.prefix(length)) : nil
    }

    private func reply(_ connection: NWConnection, with result: [String: Any]) {
        let body = (try? JSONSerialization.data(withJSONObject: result)) ?? Data("{\"ok\":false,\"error\":\"unencodable reply\"}".utf8)
        var response = Data("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: \(body.count)\r\nConnection: close\r\n\r\n".utf8)
        response.append(body)
        connection.send(content: response, completion: .contentProcessed { _ in connection.cancel() })
    }
}

/// Hands work from the HTTP queue to the main thread, where XCUITest calls must run, and waits for the answer.
final class MainThreadInbox {
    private let condition = NSCondition()
    private var jobs: [() -> Void] = []

    func submit(_ command: [String: Any], to worker: @escaping ([String: Any]) -> [String: Any]) -> [String: Any] {
        let done = DispatchSemaphore(value: 0)
        var result: [String: Any] = [:]
        condition.lock()
        jobs.append { result = worker(command); done.signal() }
        condition.signal()
        condition.unlock()
        done.wait()
        return result
    }

    /// Runs the next queued job on the calling thread, or returns after `timeout` when there is none.
    func serveNext(timeout: TimeInterval) {
        condition.lock()
        if jobs.isEmpty { condition.wait(until: Date().addingTimeInterval(timeout)) }
        let job = jobs.isEmpty ? nil : jobs.removeFirst()
        condition.unlock()
        job?()
    }
}
