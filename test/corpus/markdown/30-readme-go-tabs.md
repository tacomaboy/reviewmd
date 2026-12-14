# gopherq

A lightweight, concurrent-safe job queue for Go applications.

## Installation

```bash
go get -u github.com/example/gopherq
```

## Features

-	Non-blocking producer/consumer pattern
-	Automatic retry with exponential backoff
-	Persistent job storage via optional Redis backend
-	Graceful shutdown support
-	Metrics integration via Prometheus

## Usage

```go
package main

import (
	"context"
	"fmt"
	"log"
	"time"

	"github.com/example/gopherq"
)

func main() {
	q := gopherq.New(2, 100)

	q.Register("echo", func(ctx context.Context, job *gopherq.Job) error {
		fmt.Printf("Processing: %s\n", string(job.Payload))
		return nil
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	go func() {
		for i := 0; i < 5; i++ {
			payload := []byte(fmt.Sprintf("message-%d", i))
			if err := q.Enqueue(ctx, "echo", payload, gopherq.WithDelay(100*time.Millisecond)); err != nil {
				log.Printf("enqueue failed: %v", err)
			}
		}
	}()

	if err := q.Start(ctx); err != nil {
		log.Fatalf("queue stopped: %v", err)
	}
}
```

## Benchmark

| Operation | QPS     | Latency (p50) | Latency (p99) |
|-----------|---------|---------------|---------------|
| Enqueue   | 48,200  | 18 µs         | 142 µs        |
| Dequeue   | 42,700  | 21 µs         | 167 µs        |
| Process   | 31,500  | 28 µs         | 210 µs        |

*Tested on Intel i7-12700K, Go 1.22*

## Architecture

```mermaid
flowchart TD
	A[Producer] -->|Enqueue| B[(Queue)]
	B -->|Poll| C[Worker Pool]
	C -->|Process| D[Handler]
	D -->|Success| E[Metrics]
	C -->|Retry| B
	C -->|Fatal| F[Dead Letter Queue]
	B -->|Shutdown| G[Graceful Drain]

## Options

- `WithRetries(n int)` sets how many times a failed job runs again.
	<details>
	<summary>
		Example
	</summary>

	```go
	q := gopherq.New(4, 100, gopherq.WithRetries(3))
	```
	</details>

- `WithBackoff(d time.Duration)` sets the first retry delay; it doubles each time.

	<details>
	<summary>More</summary>

	The delay never goes above one minute.

	</details>
