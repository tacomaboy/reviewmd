# ADR-0007: Implement Real-Time Status Updates via WebSockets

## Status

>
> [!NOTE]
> Accepted — Implemented in v2.3.0

## Context
The current REST-based polling mechanism for client status updates is causing excessive server load and latency spikes during peak hours. Clients poll `/status` every 5 seconds, resulting in ~12,000 requests/minute per node. User feedback indicates noticeable delays in status reflection, especially during high-traffic events. The existing architecture does not support push-based updates, limiting scalability and user experience.

## Decision
Adopt WebSocket-based real-time communication for status updates using the `ws://` protocol. A dedicated `/status-stream` endpoint will be introduced to handle bidirectional communication. Clients will subscribe to status changes and receive updates immediately upon state transitions. The backend will use a lightweight pub/sub pattern with Redis Streams for cross-node synchronization.

## Consequences
**Positive:**  
- Reduced HTTP overhead and server load by ~85%  
- Near-zero-latency status delivery  
- Improved user experience and perceived responsiveness  

**Negative:**  
- Increased memory usage per server instance (due to persistent connections)  
- Operational complexity in managing connection lifecycle and fallback mechanisms  
- Requires client-side refactoring for WebSocket support  

```mermaid
sequenceDiagram
    participant Client
    participant Gateway
    participant StatusService
    participant Redis

    Client->>Gateway: GET /status-stream (Upgrade: websocket)
    Gateway->>StatusService: Validate subscription
    StatusService->>Redis: SUBSCRIBE status:channel:*
    Redis-->>StatusService: Confirm subscription
    StatusService-->>Gateway: Connection established
    Gateway-->>Client: HTTP 101 Switching Protocols
    loop Status Change
        StatusService->>Redis: PUBLISH status:channel:123 {"status":"online","ts":1712345678}
        Redis-->>StatusService: Message received
        StatusService->>Client: WebSocket frame: {"status":"online","ts":1712345678}
    end
```

### Evaluation of Alternatives

| Option | Pros | Cons |
|--------|------|------|
| **WebSocket (chosen)** | Low latency, full-duplex, efficient for frequent updates | Persistent connections, harder to scale horizontally |
| Server-Sent Events (SSE) | Simple, HTTP-compatible, one-way push | One-way only, limited browser support for reconnection |
| Long Polling | Works over HTTP, widely supported | High latency, inefficient (stale polls), server strain |
| Do nothing | <br> | Status quo |
| gRPC Streaming | Strong typing, efficient binary | Complex tooling, no native browser support, firewall issues |

<br>

<table>
  <thead>
    <tr><th>Metric</th><th>Before (Polling)</th><th>After (WebSocket)</th></tr>
  </thead>
  <tbody>
    <tr><td>Avg. latency</td><td>4.2s</td><td>0.08s</td></tr>
    <tr><td>Requests/min</td><td>12,000</td><td>0 (persistent)</td></tr>
    <tr><td>Memory per node</td><td>120 MB</td><td>210 MB</td></tr>
  </tbody>
</table>