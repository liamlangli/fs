export type vfs_mode = 'standalone' | 'sync'

export interface vfs_file {
  path: string
  content: string
}

export type asset_file_type = 'texture' | 'shader' | 'material' | 'script' | 'world' | 'folder'

export interface vfs_file_hash {
  path: string
  hash: string
  size: number
}

export interface vfs_splice_delta {
  type: 'splice'
  start: number
  delete_count: number
  insert: string
}

export type vfs_sync_change =
  | { type: 'upsert'; path: string; hash: string; size: number; content?: string; delta?: vfs_splice_delta }
  | { type: 'delete'; path: string }

export interface vfs_sync_result {
  token: string
  changes: vfs_sync_change[]
  files: vfs_file[]
}

export interface vfs_snapshot_store {
  load(): Promise<vfs_file[] | null>
  save(files: readonly vfs_file[]): Promise<void>
}

export interface virtual_file_system {
  readonly mode: vfs_mode
  snapshot(): Promise<vfs_file[]>
  replace_snapshot(files: readonly vfs_file[]): Promise<vfs_file[]>
  read_file(path: string): Promise<vfs_file | null>
  write_file(path: string, content: string): Promise<vfs_file>
  delete_path(path: string): Promise<void>
  copy_file(source_path: string, target_folder: string): Promise<vfs_file | null>
  import_file(folder: string, file_name: string, content: string): Promise<vfs_file>
  sync_changes?(current_files?: readonly vfs_file[]): Promise<vfs_sync_result>
}

export interface standalone_vfs_options {
  files?: readonly vfs_file[]
  store?: vfs_snapshot_store
  readonly_roots?: readonly string[]
}

export interface websocket_vfs_options {
  url: string
  request_timeout_ms?: number
}

export type create_vfs_options =
  | ({ mode?: 'standalone' } & standalone_vfs_options)
  | ({ mode: 'sync' } & websocket_vfs_options)

export class vfs_error extends Error {
  constructor(
    message: string,
    readonly code: 'readonly' | 'not-found' | 'protocol' | 'connection',
  ) {
    super(message)
    this.name = 'vfs_error'
  }
}

type sync_request =
  | { id: number; op: 'snapshot' }
  | { id: number; op: 'replace_snapshot'; files: vfs_file[] }
  | { id: number; op: 'read_file'; path: string }
  | { id: number; op: 'write_file'; path: string; content: string }
  | { id: number; op: 'delete_path'; path: string }
  | { id: number; op: 'sync_changes'; known: vfs_file_hash[] }

type sync_response =
  | { id: number; ok: true; files?: vfs_file[]; file?: vfs_file | null; changes?: vfs_sync_change[]; token?: string }
  | { id: number; ok: false; error: string; code?: vfs_error['code'] }

const default_readonly_roots = ['Engine']

export function normalize_vfs_path(path: string): string {
  return path
    .replace(/\\/g, '/')
    .split('/')
    .filter((part) => part && part !== '.')
    .join('/')
}

export function is_readonly_vfs_path(path: string, readonly_roots: readonly string[] = default_readonly_roots): boolean {
  const normalized = normalize_vfs_path(path)
  return readonly_roots.some((root) => {
    const normalized_root = normalize_vfs_path(root)
    return normalized === normalized_root || normalized.startsWith(`${normalized_root}/`)
  })
}

export function sort_vfs_files(files: readonly vfs_file[]): vfs_file[] {
  return [...files].sort((a, b) => a.path.localeCompare(b.path))
}

export function upsert_vfs_file(files: readonly vfs_file[], file: vfs_file): vfs_file[] {
  const normalized = { ...file, path: normalize_vfs_path(file.path) }
  const map = new Map<string, vfs_file>()
  for (const entry of files) map.set(normalize_vfs_path(entry.path), { ...entry, path: normalize_vfs_path(entry.path) })
  map.set(normalized.path, normalized)
  return sort_vfs_files([...map.values()])
}

export function apply_vfs_delta(content: string, delta: vfs_splice_delta): string {
  return content.slice(0, delta.start) + delta.insert + content.slice(delta.start + delta.delete_count)
}

export function apply_vfs_sync_changes(files: readonly vfs_file[], changes: readonly vfs_sync_change[]): vfs_file[] {
  let next = sort_vfs_files(files)
  for (const change of changes) {
    const path = normalize_vfs_path(change.path)
    if (change.type === 'delete') {
      next = next.filter((file) => normalize_vfs_path(file.path) !== path && !normalize_vfs_path(file.path).startsWith(`${path}/`))
      continue
    }
    const current = next.find((file) => normalize_vfs_path(file.path) === path)
    const content = change.content != null
      ? change.content
      : (change.delta && current ? apply_vfs_delta(current.content, change.delta) : current?.content ?? '')
    next = upsert_vfs_file(next, { path, content })
  }
  return next
}

export function cheap_vfs_hash(content: string): string {
  let h1 = 0xdeadbeef ^ content.length
  let h2 = 0x41c6ce57 ^ content.length
  for (let i = 0; i < content.length; i += 1) {
    const ch = content.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 2654435761)
    h2 = Math.imul(h2 ^ ch, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return `${(h2 >>> 0).toString(16).padStart(8, '0')}${(h1 >>> 0).toString(16).padStart(8, '0')}`
}

export function hash_vfs_files(files: readonly vfs_file[]): vfs_file_hash[] {
  return sort_vfs_files(files).map((file) => ({
    path: normalize_vfs_path(file.path),
    hash: cheap_vfs_hash(file.content),
    size: file.content.length,
  }))
}

export function merge_vfs_files(files: readonly vfs_file[], overlays: readonly vfs_file[], readonly_roots: readonly string[] = default_readonly_roots): vfs_file[] {
  const map = new Map<string, vfs_file>()
  for (const file of files) {
    const path = normalize_vfs_path(file.path)
    if (is_readonly_vfs_path(path, readonly_roots)) continue
    map.set(path, { ...file, path })
  }
  for (const file of overlays) {
    const path = normalize_vfs_path(file.path)
    map.set(path, { ...file, path })
  }
  return sort_vfs_files([...map.values()])
}

export function unique_vfs_path(files: readonly vfs_file[], folder: string, file_name: string): string {
  const normalized_folder = normalize_vfs_path(folder || 'Project')
  const clean_name = normalize_vfs_path(file_name).split('/').pop() || 'file'
  const dot = clean_name.lastIndexOf('.')
  const stem = dot > 0 ? clean_name.slice(0, dot) : clean_name
  const ext = dot > 0 ? clean_name.slice(dot) : ''
  const taken = new Set(files.map((file) => normalize_vfs_path(file.path)))
  let attempt = `${normalized_folder}/${clean_name}`
  let index = 2
  while (taken.has(attempt)) {
    attempt = `${normalized_folder}/${stem}_${index}${ext}`
    index += 1
  }
  return attempt
}

export function should_import_as_text(name: string, mime = ''): boolean {
  if (mime.startsWith('text/')) return true
  const lower = name.toLowerCase()
  return ['.txt', '.json', '.js', '.ts', '.wgsl', '.md', '.glsl', '.vert', '.frag', '.material', '.world'].some((ext) => lower.endsWith(ext))
}

export function create_asset_file(asset_type: asset_file_type, folder: string, index: number): vfs_file {
  const normalized_folder = normalize_vfs_path(folder || 'Project')
  if (asset_type === 'folder') {
    return {
      path: `${normalized_folder}/folder_${index}/.keep`,
      content: '',
    }
  }
  if (asset_type === 'texture') {
    return {
      path: `${normalized_folder}/texture_${index}.texture.json`,
      content: JSON.stringify({ type: 'texture', source: '', filter: 'linear', wrap: 'repeat' }, null, 2),
    }
  }
  if (asset_type === 'shader') {
    return {
      path: `${normalized_folder}/shader_${index}.wgsl`,
      content: '@fragment\nfn fs_main() -> @location(0) vec4f {\n  return vec4f(1.0, 1.0, 1.0, 1.0)\n}\n',
    }
  }
  if (asset_type === 'material') {
    return {
      path: `${normalized_folder}/material_${index}.material.json`,
      content: JSON.stringify({ type: 'material', shader: '', albedo: '', roughness: 0.5, metallic: 0.0 }, null, 2),
    }
  }
  if (asset_type === 'script') {
    return {
      path: `${normalized_folder}/script_${index}.js`,
      content: 'function start(entity) {\n}\n\nfunction update(dt, entity) {\n}\n',
    }
  }
  return {
    path: `${normalized_folder}/world_${index}.world`,
    content: JSON.stringify({ type: 'world', entities: [] }, null, 2),
  }
}

export class indexeddb_vfs_snapshot_store implements vfs_snapshot_store {
  constructor(
    private readonly db_name: string,
    private readonly store_name: string,
    private readonly key: string,
    private readonly version = 1,
  ) {}

  async load(): Promise<vfs_file[] | null> {
    const db = await this.open_db()
    try {
      return await new Promise((resolve, reject) => {
        const req = db.transaction(this.store_name, 'readonly').objectStore(this.store_name).get(this.key)
        req.onsuccess = () => resolve((req.result as vfs_file[] | undefined) ?? null)
        req.onerror = () => reject(req.error)
      })
    } finally {
      db.close()
    }
  }

  async save(files: readonly vfs_file[]): Promise<void> {
    const db = await this.open_db()
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(this.store_name, 'readwrite')
        tx.objectStore(this.store_name).put(sort_vfs_files(files), this.key)
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error)
      })
    } finally {
      db.close()
    }
  }

  private open_db(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(this.db_name, this.version)
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(this.store_name)) req.result.createObjectStore(this.store_name)
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
  }
}

export class standalone_vfs implements virtual_file_system {
  readonly mode = 'standalone' as const
  private files: vfs_file[]
  private readonly readonly_roots: readonly string[]
  private readonly store?: vfs_snapshot_store

  constructor(options: standalone_vfs_options = {}) {
    this.files = sort_vfs_files(options.files ?? [])
    this.readonly_roots = options.readonly_roots ?? default_readonly_roots
    this.store = options.store
  }

  async load_stored_snapshot(): Promise<vfs_file[] | null> {
    const stored = await this.store?.load()
    if (!stored) return null
    this.files = sort_vfs_files(stored)
    return this.snapshot()
  }

  async snapshot(): Promise<vfs_file[]> {
    return this.files.map((file) => ({ ...file }))
  }

  async replace_snapshot(files: readonly vfs_file[]): Promise<vfs_file[]> {
    this.files = sort_vfs_files(files.map((file) => ({ ...file, path: normalize_vfs_path(file.path) })))
    await this.persist()
    return this.snapshot()
  }

  async read_file(path: string): Promise<vfs_file | null> {
    const normalized = normalize_vfs_path(path)
    const file = this.files.find((entry) => normalize_vfs_path(entry.path) === normalized)
    return file ? { ...file } : null
  }

  async write_file(path: string, content: string): Promise<vfs_file> {
    this.assert_writable(path)
    const file = { path: normalize_vfs_path(path), content }
    this.files = upsert_vfs_file(this.files, file)
    await this.persist()
    return { ...file }
  }

  async delete_path(path: string): Promise<void> {
    this.assert_writable(path)
    const normalized = normalize_vfs_path(path)
    this.files = this.files.filter((file) => normalize_vfs_path(file.path) !== normalized && !normalize_vfs_path(file.path).startsWith(`${normalized}/`))
    await this.persist()
  }

  async copy_file(source_path: string, target_folder: string): Promise<vfs_file | null> {
    const source = await this.read_file(source_path)
    if (!source) return null
    const name = source.path.split('/').pop() ?? 'copied_file'
    const path = unique_vfs_path(this.files, target_folder, name)
    return await this.write_file(path, source.content)
  }

  async import_file(folder: string, file_name: string, content: string): Promise<vfs_file> {
    return await this.write_file(unique_vfs_path(this.files, folder, file_name), content)
  }

  async sync_changes(current_files: readonly vfs_file[] = this.files): Promise<vfs_sync_result> {
    this.files = sort_vfs_files(current_files)
    return { token: 'standalone', changes: [], files: await this.snapshot() }
  }

  private assert_writable(path: string): void {
    if (is_readonly_vfs_path(path, this.readonly_roots)) throw new vfs_error(`${path} is read-only`, 'readonly')
  }

  private async persist(): Promise<void> {
    await this.store?.save(this.files)
  }
}

export class websocket_vfs implements virtual_file_system {
  readonly mode = 'sync' as const
  private next_id = 1
  private socket: WebSocket | null = null
  private readonly pending = new Map<number, { resolve: (response: sync_response) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  private readonly timeout_ms: number
  private files_cache: vfs_file[] = []
  private sync_changes_supported = true

  constructor(private readonly options: websocket_vfs_options) {
    this.timeout_ms = options.request_timeout_ms ?? 12000
  }

  async snapshot(): Promise<vfs_file[]> {
    const response = await this.request({ id: 0, op: 'snapshot' })
    this.files_cache = sort_vfs_files(response.files ?? [])
    return this.files_cache.map((file) => ({ ...file }))
  }

  async replace_snapshot(files: readonly vfs_file[]): Promise<vfs_file[]> {
    const response = await this.request({ id: 0, op: 'replace_snapshot', files: sort_vfs_files(files) })
    this.files_cache = sort_vfs_files(response.files ?? [])
    return this.files_cache.map((file) => ({ ...file }))
  }

  async read_file(path: string): Promise<vfs_file | null> {
    const response = await this.request({ id: 0, op: 'read_file', path: normalize_vfs_path(path) })
    return response.file ?? null
  }

  async write_file(path: string, content: string): Promise<vfs_file> {
    const response = await this.request({ id: 0, op: 'write_file', path: normalize_vfs_path(path), content })
    if (!response.file) throw new vfs_error('sync server did not return a file', 'protocol')
    this.files_cache = upsert_vfs_file(this.files_cache, response.file)
    return response.file
  }

  async delete_path(path: string): Promise<void> {
    const normalized = normalize_vfs_path(path)
    await this.request({ id: 0, op: 'delete_path', path: normalized })
    this.files_cache = this.files_cache.filter((file) => file.path !== normalized && !file.path.startsWith(`${normalized}/`))
  }

  async copy_file(source_path: string, target_folder: string): Promise<vfs_file | null> {
    const files = await this.snapshot()
    const source = files.find((file) => file.path === normalize_vfs_path(source_path))
    if (!source) return null
    const name = source.path.split('/').pop() ?? 'copied_file'
    return await this.write_file(unique_vfs_path(files, target_folder, name), source.content)
  }

  async import_file(folder: string, file_name: string, content: string): Promise<vfs_file> {
    const files = await this.snapshot()
    return await this.write_file(unique_vfs_path(files, folder, file_name), content)
  }

  async sync_changes(current_files: readonly vfs_file[] = this.files_cache): Promise<vfs_sync_result> {
    this.files_cache = sort_vfs_files(current_files)
    if (!this.sync_changes_supported) return { token: '', changes: [], files: this.files_cache.map((file) => ({ ...file })) }
    let response: Extract<sync_response, { ok: true }>
    try {
      response = await this.request({ id: 0, op: 'sync_changes', known: hash_vfs_files(this.files_cache) })
    } catch (error) {
      if (error instanceof vfs_error && error.code === 'protocol' && error.message.includes('Unsupported operation')) {
        this.sync_changes_supported = false
        return { token: '', changes: [], files: this.files_cache.map((file) => ({ ...file })) }
      }
      throw error
    }
    const changes = response.changes ?? []
    this.files_cache = apply_vfs_sync_changes(this.files_cache, changes)
    return {
      token: response.token ?? '',
      changes,
      files: this.files_cache.map((file) => ({ ...file })),
    }
  }

  private async request(request: sync_request): Promise<Extract<sync_response, { ok: true }>> {
    const socket = await this.connect()
    const id = this.next_id++
    const message = { ...request, id } as sync_request
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new vfs_error('WebSocket VFS request timed out', 'connection'))
      }, this.timeout_ms)
      this.pending.set(id, {
        resolve: (response) => {
          if (response.ok === true) {
            resolve(response)
          } else {
            const failure = response as Extract<sync_response, { ok: false }>
            reject(new vfs_error(failure.error, failure.code ?? 'protocol'))
          }
        },
        reject,
        timer,
      })
      socket.send(JSON.stringify(message))
    })
  }

  private async connect(): Promise<WebSocket> {
    if (this.socket?.readyState === WebSocket.OPEN) return this.socket
    if (this.socket?.readyState === WebSocket.CONNECTING) {
      await new Promise<void>((resolve, reject) => {
        const socket = this.socket!
        socket.addEventListener('open', () => resolve(), { once: true })
        socket.addEventListener('error', () => reject(new vfs_error('WebSocket VFS connection failed', 'connection')), { once: true })
      })
      return this.socket!
    }
    this.socket = new WebSocket(this.options.url)
    this.socket.addEventListener('message', (event) => this.handle_message(event.data))
    this.socket.addEventListener('close', () => this.reject_pending(new vfs_error('WebSocket VFS connection closed', 'connection')))
    this.socket.addEventListener('error', () => this.reject_pending(new vfs_error('WebSocket VFS connection failed', 'connection')))
    await new Promise<void>((resolve, reject) => {
      this.socket!.addEventListener('open', () => resolve(), { once: true })
      this.socket!.addEventListener('error', () => reject(new vfs_error('WebSocket VFS connection failed', 'connection')), { once: true })
    })
    return this.socket
  }

  private handle_message(data: unknown): void {
    try {
      const text = typeof data === 'string' ? data : ''
      const response = JSON.parse(text) as sync_response
      const pending = this.pending.get(response.id)
      if (!pending) return
      clearTimeout(pending.timer)
      this.pending.delete(response.id)
      pending.resolve(response)
    } catch {
      this.reject_pending(new vfs_error('Invalid WebSocket VFS response', 'protocol'))
    }
  }

  private reject_pending(error: Error): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer)
      this.pending.delete(id)
      pending.reject(error)
    }
  }
}

export function create_virtual_file_system(options: create_vfs_options = {}): virtual_file_system {
  if (options.mode === 'sync') return new websocket_vfs(options)
  return new standalone_vfs(options)
}
