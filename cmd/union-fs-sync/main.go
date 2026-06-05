package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"

	"github.com/gorilla/websocket"
)

type fileRecord struct {
	Path    string `json:"path"`
	Content string `json:"content"`
	Hash    string `json:"hash,omitempty"`
	Size    int    `json:"size,omitempty"`
}

type fileHash struct {
	Path string `json:"path"`
	Hash string `json:"hash"`
	Size int    `json:"size"`
}

type spliceDelta struct {
	Type        string `json:"type"`
	Start       int    `json:"start"`
	DeleteCount int    `json:"delete_count"`
	Insert      string `json:"insert"`
}

type syncChange struct {
	Type    string       `json:"type"`
	Path    string       `json:"path"`
	Hash    string       `json:"hash,omitempty"`
	Size    int          `json:"size,omitempty"`
	Content *string      `json:"content,omitempty"`
	Delta   *spliceDelta `json:"delta,omitempty"`
}

type request struct {
	ID      int          `json:"id"`
	Op      string       `json:"op"`
	Path    string       `json:"path"`
	Content string       `json:"content"`
	Files   []fileRecord `json:"files"`
	Known   []fileHash   `json:"known"`
}

type response struct {
	ID      int          `json:"id"`
	OK      bool         `json:"ok"`
	Error   string       `json:"error,omitempty"`
	Code    string       `json:"code,omitempty"`
	File    *fileRecord  `json:"file,omitempty"`
	Files   []fileRecord `json:"files,omitempty"`
	Changes []syncChange `json:"changes,omitempty"`
	Token   string       `json:"token,omitempty"`
}

type session struct {
	root     string
	workers  int
	upgrader websocket.Upgrader
	mu       sync.Mutex
	baseline map[string]fileRecord
	seq      uint64
}

func main() {
	rootFlag := flag.String("root", ".", "local directory to expose")
	hostFlag := flag.String("host", "127.0.0.1", "host to bind")
	portFlag := flag.Int("port", 8787, "port to bind")
	workersFlag := flag.Int("workers", runtime.NumCPU(), "concurrent file hashing workers")
	flag.Parse()

	root, err := filepath.Abs(*rootFlag)
	if err != nil {
		log.Fatal(err)
	}
	workers := *workersFlag
	if workers < 1 {
		workers = 1
	}

	s := &session{
		root:    root,
		workers: workers,
		upgrader: websocket.Upgrader{
			CheckOrigin: func(_ *http.Request) bool { return true },
		},
		baseline: map[string]fileRecord{},
	}

	http.HandleFunc("/", s.handleWebSocket)
	addr := fmt.Sprintf("%s:%d", *hostFlag, *portFlag)
	log.Printf("union-fs-sync-go %s -> ws://%s (workers=%d)", root, addr, workers)
	log.Fatal(http.ListenAndServe(addr, nil))
}

func (s *session) handleWebSocket(w http.ResponseWriter, r *http.Request) {
	conn, err := s.upgrader.Upgrade(w, r, nil)
	if err != nil {
		log.Printf("upgrade failed: %v", err)
		return
	}
	defer conn.Close()

	for {
		_, data, err := conn.ReadMessage()
		if err != nil {
			return
		}
		var req request
		if err := json.Unmarshal(data, &req); err != nil {
			_ = conn.WriteJSON(response{ID: 0, OK: false, Error: "Invalid JSON request", Code: "protocol"})
			continue
		}
		_ = conn.WriteJSON(s.dispatch(req))
	}
}

func (s *session) dispatch(req request) response {
	s.mu.Lock()
	defer s.mu.Unlock()

	switch req.Op {
	case "snapshot":
		files, err := scanSnapshot(s.root, s.workers)
		if err != nil {
			return protocolError(req.ID, err)
		}
		s.baseline = indexFiles(files)
		return response{ID: req.ID, OK: true, Files: stripHash(files)}
	case "sync_changes":
		files, err := scanSnapshot(s.root, s.workers)
		if err != nil {
			return protocolError(req.ID, err)
		}
		changes := diffSnapshots(s.baseline, indexFiles(files))
		s.baseline = indexFiles(files)
		s.seq++
		return response{ID: req.ID, OK: true, Changes: changes, Token: fmt.Sprintf("%d", s.seq)}
	case "replace_snapshot":
		if err := replaceSnapshot(s.root, req.Files); err != nil {
			return protocolError(req.ID, err)
		}
		files, err := scanSnapshot(s.root, s.workers)
		if err != nil {
			return protocolError(req.ID, err)
		}
		s.baseline = indexFiles(files)
		return response{ID: req.ID, OK: true, Files: stripHash(files)}
	case "read_file":
		record, ok, err := readFileRecord(s.root, req.Path)
		if err != nil {
			return protocolError(req.ID, err)
		}
		if !ok {
			return response{ID: req.ID, OK: true}
		}
		stripped := fileRecord{Path: record.Path, Content: record.Content}
		return response{ID: req.ID, OK: true, File: &stripped}
	case "write_file":
		record, err := writeFileRecord(s.root, req.Path, req.Content)
		if err != nil {
			return protocolError(req.ID, err)
		}
		s.baseline[record.Path] = record
		stripped := fileRecord{Path: record.Path, Content: record.Content}
		return response{ID: req.ID, OK: true, File: &stripped}
	case "delete_path":
		vfsPath := normalizeVFSPath(req.Path)
		fullPath, err := safePath(s.root, vfsPath)
		if err != nil {
			return protocolError(req.ID, err)
		}
		if err := os.RemoveAll(fullPath); err != nil {
			return protocolError(req.ID, err)
		}
		for path := range s.baseline {
			if path == vfsPath || strings.HasPrefix(path, vfsPath+"/") {
				delete(s.baseline, path)
			}
		}
		return response{ID: req.ID, OK: true}
	default:
		return response{ID: req.ID, OK: false, Error: "Unsupported operation", Code: "protocol"}
	}
}

func scanSnapshot(root string, workers int) ([]fileRecord, error) {
	paths := []string{}
	if err := filepath.WalkDir(root, func(path string, entry os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() {
			return nil
		}
		if !entry.Type().IsRegular() || entry.Name() == ".DS_Store" {
			return nil
		}
		relative, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		paths = append(paths, normalizeVFSPath(relative))
		return nil
	}); err != nil {
		return nil, err
	}

	jobs := make(chan string)
	results := make(chan fileResult)
	var wg sync.WaitGroup
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for vfsPath := range jobs {
				fullPath, err := safePath(root, vfsPath)
				if err != nil {
					results <- fileResult{err: err}
					continue
				}
				content, err := os.ReadFile(fullPath)
				if err != nil {
					results <- fileResult{err: err}
					continue
				}
				sum := sha256.Sum256(content)
				results <- fileResult{
					record: fileRecord{
						Path:    vfsPath,
						Content: string(content),
						Hash:    hex.EncodeToString(sum[:]),
						Size:    len(content),
					},
				}
			}
		}()
	}
	go func() {
		for _, path := range paths {
			jobs <- path
		}
		close(jobs)
		wg.Wait()
		close(results)
	}()

	files := []fileRecord{}
	for result := range results {
		if result.err != nil {
			return nil, result.err
		}
		files = append(files, result.record)
	}
	sort.Slice(files, func(i, j int) bool { return files[i].Path < files[j].Path })
	return files, nil
}

type fileResult struct {
	record fileRecord
	err    error
}

func diffSnapshots(previous map[string]fileRecord, current map[string]fileRecord) []syncChange {
	changes := []syncChange{}
	for path := range previous {
		if _, ok := current[path]; !ok {
			changes = append(changes, syncChange{Type: "delete", Path: path})
		}
	}
	for path, next := range current {
		old, ok := previous[path]
		if ok && old.Hash == next.Hash {
			continue
		}
		change := syncChange{Type: "upsert", Path: path, Hash: next.Hash, Size: next.Size}
		if ok {
			change.Delta = makeSpliceDelta(old.Content, next.Content)
		} else {
			content := next.Content
			change.Content = &content
		}
		changes = append(changes, change)
	}
	sort.Slice(changes, func(i, j int) bool { return changes[i].Path < changes[j].Path })
	return changes
}

func makeSpliceDelta(oldContent string, nextContent string) *spliceDelta {
	prefix := 0
	maxPrefix := min(len(oldContent), len(nextContent))
	for prefix < maxPrefix && oldContent[prefix] == nextContent[prefix] {
		prefix++
	}

	oldSuffix := len(oldContent)
	nextSuffix := len(nextContent)
	for oldSuffix > prefix && nextSuffix > prefix && oldContent[oldSuffix-1] == nextContent[nextSuffix-1] {
		oldSuffix--
		nextSuffix--
	}

	return &spliceDelta{
		Type:        "splice",
		Start:       prefix,
		DeleteCount: oldSuffix - prefix,
		Insert:      nextContent[prefix:nextSuffix],
	}
}

func replaceSnapshot(root string, files []fileRecord) error {
	existing, err := scanSnapshot(root, runtime.NumCPU())
	if err != nil {
		return err
	}
	nextPaths := map[string]bool{}
	for _, file := range files {
		nextPaths[normalizeVFSPath(file.Path)] = true
	}
	for _, file := range existing {
		if !nextPaths[file.Path] {
			fullPath, err := safePath(root, file.Path)
			if err != nil {
				return err
			}
			if err := os.Remove(fullPath); err != nil && !os.IsNotExist(err) {
				return err
			}
		}
	}
	for _, file := range files {
		if _, err := writeFileRecord(root, file.Path, file.Content); err != nil {
			return err
		}
	}
	return nil
}

func readFileRecord(root string, vfsPath string) (fileRecord, bool, error) {
	normalized := normalizeVFSPath(vfsPath)
	fullPath, pathErr := safePath(root, normalized)
	if pathErr != nil {
		return fileRecord{}, false, pathErr
	}
	content, err := os.ReadFile(fullPath)
	if os.IsNotExist(err) {
		return fileRecord{}, false, nil
	}
	if err != nil {
		return fileRecord{}, false, err
	}
	sum := sha256.Sum256(content)
	return fileRecord{
		Path:    normalized,
		Content: string(content),
		Hash:    hex.EncodeToString(sum[:]),
		Size:    len(content),
	}, true, nil
}

func writeFileRecord(root string, vfsPath string, content string) (fileRecord, error) {
	normalized := normalizeVFSPath(vfsPath)
	fullPath, err := safePath(root, normalized)
	if err != nil {
		return fileRecord{}, err
	}
	if err := os.MkdirAll(filepath.Dir(fullPath), 0o755); err != nil {
		return fileRecord{}, err
	}
	bytes := []byte(content)
	if err := os.WriteFile(fullPath, bytes, 0o644); err != nil {
		return fileRecord{}, err
	}
	sum := sha256.Sum256(bytes)
	return fileRecord{
		Path:    normalized,
		Content: content,
		Hash:    hex.EncodeToString(sum[:]),
		Size:    len(bytes),
	}, nil
}

func indexFiles(files []fileRecord) map[string]fileRecord {
	index := map[string]fileRecord{}
	for _, file := range files {
		index[file.Path] = file
	}
	return index
}

func stripHash(files []fileRecord) []fileRecord {
	stripped := make([]fileRecord, 0, len(files))
	for _, file := range files {
		stripped = append(stripped, fileRecord{Path: file.Path, Content: file.Content})
	}
	return stripped
}

func normalizeVFSPath(input string) string {
	parts := strings.FieldsFunc(strings.ReplaceAll(input, "\\", "/"), func(r rune) bool { return r == '/' })
	clean := make([]string, 0, len(parts))
	for _, part := range parts {
		if part == "" || part == "." {
			continue
		}
		clean = append(clean, part)
	}
	return strings.Join(clean, "/")
}

func safePath(root string, vfsPath string) (string, error) {
	resolved := filepath.Clean(filepath.Join(root, normalizeVFSPath(vfsPath)))
	if resolved != root && !strings.HasPrefix(resolved, root+string(os.PathSeparator)) {
		return "", fmt.Errorf("path escapes sync root: %s", vfsPath)
	}
	return resolved, nil
}

func protocolError(id int, err error) response {
	return response{ID: id, OK: false, Error: fmt.Sprint(err), Code: "protocol"}
}
