# petal-store

![npm](https://img.shields.io/npm/v/petal-store)
![License](https://img.shields.io/npm/l/petal-store)
![Build](https://img.shields.io/github/actions/workflow/status/petal-store/petal-store/ci.yml)
![Size](https://img.shields.io/bundlephobia/minzip/petal-store)

A lightweight, type-safe state management library for TypeScript applications—inspired by functional reactive patterns, but with zero dependencies and a clean, minimal API.

---

## Quick Start

```ts
import { createStore, select, update } from 'petal-store';

interface CounterState {
  count: number;
  lastUpdated: number;
}

const store = createStore<CounterState>({
  count: 0,
  lastUpdated: Date.now(),
});

// Subscribe to changes
store.select((state) => state.count).subscribe((count) => {
  console.log(`Count is now: ${count}`);
});

// Update state immutably
store.update((state) => ({
  ...state,
  count: state.count + 1,
  lastUpdated: Date.now(),
}));
```

---

### `createStore`

Initializes a new store with the given initial state.

| Parameter | Type | Description |
|-----------|------|-------------|
| `initialState` | `T` | The initial state object. Must be serializable. |

```ts
const store = createStore<MyState>({ value: 0 });
```

---

### `select`

Returns an observable-like stream for a slice of the state.

| Parameter | Type | Description |
|-----------|------|-------------|
| `selector` | `(state: T) => R` | A function that extracts a value from the state. |

```ts
store.select((s) => s.user?.name).subscribe((name) => {
  console.log(`Hello, ${name ?? 'Guest'}`);
});
```

---

### `update`

Applies a pure update function to the state.

| Parameter | Type | Description |
|-----------|------|-------------|
| `updater` | `(state: T) => Partial<T>` | A function returning the new state (or partial state). |

```ts
store.update((state) => ({ ...state, count: state.count + 1 }));
```

---

### Migration from v1.x to v2.x

```diff
- import { Store } from 'petal-store';
+ import { createStore, select, update } from 'petal-store';

- const store = new Store({ count: 0 });
+ const store = createStore({ count: 0 });

- store.pipe(select('count')).subscribe(...);
+ store.select(s => s.count).subscribe(...);

- store.patch({ count: store.state.count + 1 });
+ store.update(s => ({ ...s, count: s.count + 1 }));
```

---

### Complexity Note

The `update` operation runs in linear time relative to state size:

$$
O(n) = \sum_{i=1}^{k} \text{depth}_i
$$

where $k$ is the number of nested properties modified.

---

<details>
<summary><kbd>Ctrl</kbd>+<kbd>C</kbd> — How do I unsubscribe from a stream?</summary>

<br>

Call `.unsubscribe()` on the subscription object returned by `.subscribe()`:

```ts
const sub = store.select(s => s.count).subscribe(console.log);
// Later...
sub.unsubscribe();
```

</details>

<details>
<summary>How do I handle async updates?</summary>

<br>

`petal-store` is synchronous by design. For async logic, use middleware or wrap your updates:

```ts
async function fetchAndStore() {
  const data = await fetch('/api/data').then(r => r.json());
  store.update(state => ({ ...state, data }));
}
```

</details>

<details>
<summary>Can I use it with React?</summary>

<br>

Yes! Use `useSyncExternalStore` (React 18+) or our optional `@petal-store/react` adapter:

```ts
const count = useStore(store, s => s.count);
```

</details>