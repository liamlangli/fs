# @liamlangli/fs

Virtual file system adapters for Union-style web apps.

## Modes

- `standalone`: in-memory files with optional IndexedDB snapshot persistence.
- `sync`: browser WebSocket client that mirrors operations to the local Go filesystem bridge.

## Browser sync

```ts
import { create_virtual_file_system } from '@liamlangli/fs'

const vfs = create_virtual_file_system({ mode: 'sync', url: 'ws://localhost:8787' })
const files = await vfs.snapshot()
await vfs.write_file('Project/notes/todo.txt', 'hello')
```

## Local bridge

Go bridge with concurrent hashing and delta sync:

```sh
go run ./cmd/union-fs-sync --root ./Project --port 8787 --workers 8
```

Then open Union with:

```text
https://localhost:5001/?fs=sync&fs_ws=ws://127.0.0.1:8787
```

## Delta protocol

`sync_changes` compares the current local filesystem against the connection's previous snapshot. The Go bridge scans and SHA-256 hashes files concurrently, then returns:

- `delete` changes with only a path.
- new files with full content and hash.
- modified files with `{ type: "splice", start, delete_count, insert }` plus the new hash and size.
