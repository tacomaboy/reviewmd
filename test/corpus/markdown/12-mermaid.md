# AetherLink Network Architecture Overview

AetherLink is a decentralized, self-healing mesh network designed for low-latency communication in remote or disaster-stricken regions. It combines LoRaWAN, Bluetooth 5.3, and Wi-Fi 6E modalities with dynamic protocol selection based on environmental conditions and node availability. Each node operates autonomously while coordinating via a lightweight consensus protocol to maintain global routing tables and optimize data paths.

```mermaid
flowchart TD
    subgraph "Edge Layer"
        A[Sensor Node] -->|LoRa| B(Gateway Node)
        C[Mobile User] -->|BLE| D(Node Mesh)
    end

    subgraph "Mesh Layer"
        B --> E[Relay Node]
        D --> E
        E --> F[Cluster Head]
    end

    subgraph "Core Layer"
        F --> G[AetherLink Control Plane]
        G --> H[Global Routing DB]
        G --> I[Energy Tracker]
    end

    style G fill:#f9f,stroke:#333,stroke-width:2px
```

The system operates in three logical layers: Edge, Mesh, and Core. Edge nodes (sensors and mobile devices) initiate data transmission using the most energy-efficient radio modality available. Mesh layer nodes form an adaptive topology where each relay dynamically evaluates link quality, battery status, and congestion before forwarding packets. Cluster heads periodically synchronize state with the control plane, which maintains a distributed hash table (DHT) of reachable nodes and their current health metrics.

```mermaid
sequenceDiagram
    participant Sensor
    participant Gateway
    participant ClusterHead
    participant ControlPlane
    participant RoutingDB

    Sensor->>Gateway: Broadcast Hello (LoRa, 15 min interval)
    Gateway->>ClusterHead: Join Request + Signal Metrics
    ClusterHead->>RoutingDB: Register Node ID + Radio Profile
    RoutingDB-->>ClusterHead: Assign Route ID + Next Hop
    ClusterHead-->>Gateway: Ack + Routing Table Snapshot
    Gateway->>Sensor: Uplink Confirmation + Schedule
    Sensor->>ClusterHead: Data Packet (via multi-hop)
    ClusterHead->>ControlPlane: Telemetry + Route Cost Report
    ControlPlane->>RoutingDB: Update Link Weights + DHT Entry
```

Data flows through the system in response to sensor events or user commands. When a gateway detects a new sensor, it initiates a join sequence involving signal strength reporting and profile negotiation. The cluster head assigns a unique route ID and updates the global routing database, which recalculates optimal paths using a modified Dijkstra’s algorithm incorporating real-time energy consumption estimates. All control traffic is encrypted with AES-128-GCM using rotating keys derived from elliptic-curve Diffie–Hellman handshakes. The architecture supports up to 10,000 nodes per cluster and automatically partitions into sub-meshes during network fragmentation, remerging when connectivity is restored.
