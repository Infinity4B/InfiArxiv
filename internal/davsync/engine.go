package davsync

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"infiarxiv/internal/fsutil"
	"infiarxiv/internal/library"
)

// The server's folder mirrors the library folder: library.json, the
// category list and a folder per paper, so its files can be read there
// too. Beside them, metaDir holds what syncing needs:
//
//   - deleted/<paperId>~<unix ms>.json, a tombstone per deleted paper, so
//     a paper deleted on one computer is deleted on the others rather
//     than uploaded again by them. The time is in the name, so one
//     listing tells every deletion;
//   - tmp/, where files are uploaded before they are moved into place, so
//     nobody reads a file half uploaded.
//
// On this computer, the state of the last sync (State) and the files
// being transferred are kept in the app's data folder.
const (
	metaDir    = ".infiarxiv-sync"
	tmpDir     = metaDir + "/tmp"
	deletedDir = metaDir + "/deleted"

	// staleTemp is how old another computer's upload left in tmp/ must be
	// to be taken as abandoned.
	staleTemp = 24 * time.Hour
	// maxRootFile caps what is read into memory of the index files.
	maxRootFile = 64 << 20
)

// Options configure a sync.
type Options struct {
	// Dir is the folder in the app's data folder where syncing keeps its
	// state and the files in transfer.
	Dir string
	// Host names this computer in the names of conflict copies.
	Host string
	// Busy reports papers whose files are not to be touched now, such as
	// those being translated; they are synced next time.
	Busy func(paperID string) bool
	// Progress, if not nil, is told how many of the transfers are done.
	Progress func(Progress)
	// Now is the clock; time.Now when nil.
	Now func() time.Time
}

// Progress is how far a sync got.
type Progress struct {
	Done  int    `json:"done"`
	Total int    `json:"total"`
	File  string `json:"file"`
}

// Result is what a sync did.
type Result struct {
	Uploaded   int   `json:"uploaded"`
	Downloaded int   `json:"downloaded"`
	Deleted    int   `json:"deleted"`
	Conflicts  int   `json:"conflicts"`
	Bytes      int64 `json:"bytes"`
	// Changed are the papers that are new or changed here, and Removed
	// those removed here.
	Changed []library.Paper `json:"-"`
	Removed []library.Paper `json:"-"`
	// Skipped are papers left for the next sync.
	Skipped []string `json:"skipped"`
}

// errMoved stops a sync whose library folder moved meanwhile.
var errMoved = errors.New("文库位置已更改，同步已停止，下次同步时会继续")

// errChanged is returned by an operation on a file that changed since it
// was looked at: it is left for the next sync.
var errChanged = errors.New("file changed during sync")

type localFile struct {
	Size  int64
	MTime int64
}

type remoteTree struct {
	files      map[string]Entry
	dirs       map[string]bool
	tombstones map[string]time.Time
	temps      []Entry
	exists     bool
	// nested is set when an entry below a folder was listed.
	nested bool
}

type run struct {
	ctx   context.Context
	c     *Client
	lib   *library.Library
	st    *stateFile
	opts  Options
	root  string
	trust bool
	base  State
	tree  *remoteTree
	local map[string]localFile
	// paperFiles groups the three file snapshots by paper so planning does not
	// rescan every file for every paper.
	paperFiles  map[string]map[string]bool
	localPapers map[string]bool
	stage       string
	res         *Result

	done, total int
}

// Sync syncs the library with the server's folder, keeping its state in
// st. Every change is checked against what the other side had at the last
// sync:
//
//   - a file changed on one side only is copied to the other, and one
//     deleted on one side only is deleted on the other;
//   - a file changed on both sides is kept as changed last, and the other
//     version is kept beside it as a conflict copy;
//   - the index is merged paper by paper (library.MergeIndex), and the
//     category list name by name;
//   - a deleted paper leaves a tombstone, and is deleted wherever it was
//     not modified since.
//
// Everything is checked before anything changes, each file is replaced
// whole, and the state is saved after each one, so a sync that stops
// part way loses nothing and the next one goes on from there.
func Sync(ctx context.Context, c *Client, user string, lib *library.Library, st *stateFile, opts Options) (*Result, error) {
	if opts.Now == nil {
		opts.Now = time.Now
	}
	if opts.Busy == nil {
		opts.Busy = func(string) bool { return false }
	}
	r := &run{ctx: ctx, c: c, lib: lib, st: st, opts: opts, res: &Result{Skipped: []string{}}}
	key := c.URL() + "\n" + user
	if err := st.update(func(s *State) {
		if s.Key != key {
			// Another server, folder or account: nothing is known of it.
			*s = State{Key: key, Device: s.Device, Deleted: s.Deleted}
		}
	}); err != nil {
		return nil, err
	}
	r.base = st.get()
	r.root = lib.Root()
	r.trust = r.base.Root == r.root
	r.stage = filepath.Join(opts.Dir, "staging")
	_ = os.RemoveAll(r.stage)
	if err := os.MkdirAll(r.stage, 0o700); err != nil {
		return nil, err
	}
	defer os.RemoveAll(r.stage)
	err := r.sync()
	if ferr := st.flush(); err == nil {
		err = ferr
	}
	if errors.Is(err, context.Canceled) || ctx.Err() != nil && err != nil {
		err = ErrCanceled
	}
	return r.res, err
}

func (r *run) sync() error {
	if err := r.listRemote(); err != nil {
		return err
	}
	if err := r.prepareRemote(); err != nil {
		return err
	}
	if err := r.scanLocal(); err != nil {
		return err
	}
	r.indexPaperFiles()
	remoteData, remoteIdx, err := r.remoteIndex()
	if err != nil {
		return err
	}
	local := r.lib.List()
	deletions := r.deletions(local)
	tombs := map[string]time.Time{}
	for id, at := range r.tree.tombstones {
		tombs[id] = at
	}
	for id, at := range deletions {
		at = tombstoneTime(at)
		deletions[id] = at
		if at.After(tombs[id]) {
			tombs[id] = at
		}
	}
	plan := library.MergeIndex(local, remoteIdx, tombs)

	// What to do is worked out for every paper before anything is done.
	type paperOps struct {
		id  string
		ops []op
	}
	var work []paperOps
	busy := map[string]bool{}
	for _, p := range plan {
		if r.opts.Busy(p.ID) {
			busy[p.ID] = true
			r.res.Skipped = append(r.res.Skipped, p.ID)
			continue
		}
		ops, err := r.planPaper(p)
		if err != nil {
			return err
		}
		if len(ops) > 0 {
			work = append(work, paperOps{p.ID, ops})
			r.total += len(ops)
		}
	}
	r.progress("")

	// Deletions are recorded first, so no other computer brings the
	// papers back while this sync goes on.
	for id, at := range deletions {
		if err := r.putTombstone(id, at); err != nil {
			return err
		}
	}
	for _, w := range work {
		if err := r.runPaper(w.id, w.ops); err != nil {
			return err
		}
	}
	// Papers being translated here stay, whatever happened elsewhere; the
	// next sync settles them.
	for _, p := range local {
		if busy[p.ID] || r.opts.Busy(p.ID) {
			busy[p.ID] = true
		}
	}
	live, err := r.syncIndex(remoteData, remoteIdx, tombs, busy)
	if err != nil {
		return err
	}
	if err := r.syncCategories(); err != nil {
		return err
	}
	if err := r.syncTagColors(); err != nil {
		return err
	}
	// Folders of deleted papers go once the index no longer names them.
	var dead []string
	for id := range tombs {
		if live[id] || busy[id] {
			continue
		}
		dead = append(dead, id)
		if r.tree.dirs[id] {
			if err := r.c.Delete(r.ctx, id, true); err != nil {
				return err
			}
			delete(r.tree.dirs, id)
		}
	}
	return r.st.update(func(s *State) {
		for rel := range s.Files {
			if id, _, _ := strings.Cut(rel, "/"); slices.Contains(dead, id) {
				delete(s.Files, rel)
			}
		}
		s.Root = r.root
		s.LastSync = r.opts.Now()
		// Deletions noted before this sync are recorded now, or were of
		// papers added again.
		for id, at := range r.base.Deleted {
			if current, ok := s.Deleted[id]; ok && current.Equal(at) {
				delete(s.Deleted, id)
			}
		}
	})
}

func (r *run) progress(file string) {
	if r.opts.Progress != nil {
		r.opts.Progress(Progress{Done: r.done, Total: r.total, File: file})
	}
}

// ------------------------------------------------------------------ remote

func (r *run) listRemote() error {
	depth := r.base.Depth
	if depth != "1" {
		entries, err := r.c.List(r.ctx, "", "infinity")
		switch {
		case err == nil:
			t := buildTree(entries)
			if t.complete() {
				r.tree = t
				return r.setDepth("infinity")
			}
			// A server may answer with one level only: list each folder.
		case IsNotFound(err):
			r.tree = buildTree(nil)
			return nil
		case !errors.Is(err, ErrDepth):
			return err
		}
	}
	if err := r.setDepth("1"); err != nil {
		return err
	}
	top, err := r.c.List(r.ctx, "", "1")
	if IsNotFound(err) {
		r.tree = buildTree(nil)
		return nil
	}
	if err != nil {
		return err
	}
	all := slices.Clone(top)
	for _, e := range top {
		if !e.Dir || e.Path == "" {
			continue
		}
		var dirs []string
		switch {
		case e.Path == metaDir:
			dirs = []string{deletedDir, tmpDir}
		case library.ValidID(e.Path):
			dirs = []string{e.Path}
		}
		for _, d := range dirs {
			list, err := r.c.List(r.ctx, d, "1")
			if IsNotFound(err) {
				continue
			}
			if err != nil {
				return err
			}
			all = append(all, list...)
		}
	}
	r.tree = buildTree(all)
	return nil
}

func (r *run) setDepth(d string) error {
	if r.base.Depth == d {
		return nil
	}
	r.base.Depth = d
	return r.st.update(func(s *State) { s.Depth = d })
}

func buildTree(entries []Entry) *remoteTree {
	t := &remoteTree{files: map[string]Entry{}, dirs: map[string]bool{}, tombstones: map[string]time.Time{}}
	for _, e := range entries {
		e.ETag = normETag(e.ETag)
		if e.Path == "" {
			t.exists = true
			continue
		}
		dir, name, nested := strings.Cut(e.Path, "/")
		t.nested = t.nested || nested
		switch {
		case !nested && e.Dir:
			t.dirs[dir] = true
		case !nested && (dir == library.IndexFile || dir == library.CategoriesFile || dir == library.TagColorsFile):
			t.files[dir] = e
		case e.Dir:
			if dir == metaDir {
				t.dirs[e.Path] = true
			}
		case dir == metaDir && strings.HasPrefix(name, "deleted/"):
			if id, at, ok := parseTombstone(strings.TrimPrefix(name, "deleted/")); ok && at.After(t.tombstones[id]) {
				t.tombstones[id] = at
			}
		case dir == metaDir && strings.HasPrefix(name, "tmp/") && !strings.Contains(strings.TrimPrefix(name, "tmp/"), "/"):
			t.temps = append(t.temps, e)
		case library.ValidID(dir) && validName(name):
			t.files[e.Path] = e
		}
	}
	return t
}

// complete reports whether a listing that should hold every level does:
// when there are folders, something is in them, as paper folders and the
// sync folder are never all empty.
func (t *remoteTree) complete() bool {
	return len(t.dirs) == 0 || t.nested
}

func normETag(s string) string {
	s = strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(s), "W/"))
	return strings.Trim(s, `"`)
}

// validName reports whether name is a file of a paper's folder to sync:
// not one being written, nor one of Finder's.
func validName(name string) bool {
	return name != "" && !strings.ContainsAny(name, `/\`) && name != "." && name != ".." &&
		!fsutil.Skipped(name) && name != ".DS_Store" && !strings.HasPrefix(name, "._") && !strings.HasSuffix(name, ".part")
}

// tombstoneTime is a deletion time as tombstones record it: in
// milliseconds, rounded up, so that it is never before the deletion.
func tombstoneTime(at time.Time) time.Time {
	return time.UnixMilli((at.UnixNano() + 999_999) / 1_000_000)
}

func tombstoneName(id string, at time.Time) string {
	return fmt.Sprintf("%s~%d.json", id, tombstoneTime(at).UnixMilli())
}

func parseTombstone(name string) (string, time.Time, bool) {
	base, ok := strings.CutSuffix(name, ".json")
	if !ok {
		return "", time.Time{}, false
	}
	i := strings.LastIndexByte(base, '~')
	if i <= 0 {
		return "", time.Time{}, false
	}
	ms, err := strconv.ParseInt(base[i+1:], 10, 64)
	if err != nil || !library.ValidID(base[:i]) {
		return "", time.Time{}, false
	}
	return base[:i], time.UnixMilli(ms), true
}

// prepareRemote makes the server's folders, and removes uploads that
// never finished: this computer's, and others' left long ago.
func (r *run) prepareRemote() error {
	if !r.tree.exists {
		if err := r.c.MkdirAll(r.ctx, ""); err != nil {
			return err
		}
		r.tree.exists = true
	}
	for _, d := range []string{metaDir, deletedDir, tmpDir} {
		if r.tree.dirs[d] {
			continue
		}
		if err := r.c.Mkdir(r.ctx, d); err != nil {
			return err
		}
		r.tree.dirs[d] = true
	}
	mine := r.base.Device + "-"
	for _, e := range r.tree.temps {
		name := e.Path[strings.LastIndexByte(e.Path, '/')+1:]
		if strings.HasPrefix(name, mine) || !e.Modified.IsZero() && r.opts.Now().Sub(e.Modified) > staleTemp {
			if err := r.c.Delete(r.ctx, e.Path, false); err != nil {
				return err
			}
		}
	}
	return nil
}

// remoteIndex returns the server's index, nil when there is none, from
// the copy kept of it when it has not changed since.
func (r *run) remoteIndex() ([]byte, []library.Paper, error) {
	data, err := r.rootFile(library.IndexFile)
	if err != nil || data == nil {
		return nil, nil, err
	}
	list, err := library.DecodeIndex(data)
	if err != nil {
		return nil, nil, fmt.Errorf("远端的%w", err)
	}
	return data, list, nil
}

func (r *run) cachePath(name string) string { return filepath.Join(r.opts.Dir, "remote-"+name) }

// rootFile returns the server's copy of a file beside the index, nil when
// it has none.
func (r *run) rootFile(name string) ([]byte, error) {
	e, ok := r.tree.files[name]
	if !ok {
		return nil, nil
	}
	if b, ok := r.base.Files[name]; ok && remoteSame(e, b) {
		if data, err := os.ReadFile(r.cachePath(name)); err == nil && hashBytes(data) == b.Hash {
			return data, nil
		}
	}
	var buf limitedBuffer
	got, err := r.c.Get(r.ctx, name, &buf)
	if err != nil {
		return nil, err
	}
	data := buf.Bytes()
	if err := r.remember(name, data, e); err != nil {
		return nil, err
	}
	if got.Size != e.Size {
		// It changed since it was listed: what was read is not what was
		// listed, so it is read again next time.
		_ = r.st.update(func(s *State) { delete(s.Files, name) })
	}
	return data, nil
}

// remember keeps the server's copy of a file beside the index, as e.
func (r *run) remember(name string, data []byte, e Entry) error {
	if err := os.WriteFile(r.cachePath(name), data, 0o600); err != nil {
		return err
	}
	fs := FileState{Hash: hashBytes(data), ETag: normETag(e.ETag), RSize: e.Size, RMod: e.Modified.Unix()}
	r.base.Files[name] = fs
	return r.st.update(func(s *State) { s.Files[name] = fs })
}

type limitedBuffer struct{ bytes.Buffer }

func (b *limitedBuffer) Write(p []byte) (int, error) {
	if b.Len()+len(p) > maxRootFile {
		return 0, errors.New("远端文件过大")
	}
	return b.Buffer.Write(p)
}

func (r *run) putTombstone(id string, at time.Time) error {
	if t, ok := r.tree.tombstones[id]; ok && !t.Before(at) {
		return nil
	}
	body, _ := json.Marshal(map[string]any{"id": id, "deletedAt": at, "host": r.opts.Host})
	if err := r.c.Put(r.ctx, deletedDir+"/"+tombstoneName(id, at), bytes.NewReader(body), int64(len(body))); err != nil {
		return err
	}
	r.tree.tombstones[id] = at
	return nil
}

// ------------------------------------------------------------------- local

// hold runs fn with the library held still, unless it moved since the sync
// began.
func (r *run) hold(fn func(root string) error) error {
	return r.lib.Exclusive(func(root string) error {
		if root != r.root {
			return errMoved
		}
		return fn(root)
	})
}

func (r *run) scanLocal() error {
	r.local = map[string]localFile{}
	return r.hold(func(root string) error {
		dirs, err := os.ReadDir(root)
		if err != nil {
			return err
		}
		for _, d := range dirs {
			if !d.IsDir() || !library.ValidID(d.Name()) {
				continue
			}
			entries, err := os.ReadDir(filepath.Join(root, d.Name()))
			if err != nil {
				return err
			}
			for _, e := range entries {
				if !e.Type().IsRegular() || !validName(e.Name()) {
					continue
				}
				info, err := e.Info()
				if err != nil {
					continue
				}
				r.local[d.Name()+"/"+e.Name()] = localFile{Size: info.Size(), MTime: info.ModTime().UnixNano()}
			}
		}
		return nil
	})
}

func (r *run) indexPaperFiles() {
	r.paperFiles = map[string]map[string]bool{}
	r.localPapers = map[string]bool{}
	add := func(rel string, local bool) {
		id, _, ok := strings.Cut(rel, "/")
		if !ok || !library.ValidID(id) {
			return
		}
		if r.paperFiles[id] == nil {
			r.paperFiles[id] = map[string]bool{}
		}
		r.paperFiles[id][rel] = true
		if local {
			r.localPapers[id] = true
		}
	}
	for rel := range r.local {
		add(rel, true)
	}
	for rel := range r.tree.files {
		add(rel, false)
	}
	for rel := range r.base.Files {
		add(rel, false)
	}
}

// deletions are the papers deleted here since the last sync, with when.
func (r *run) deletions(local []library.Paper) map[string]time.Time {
	out := map[string]time.Time{}
	has := map[string]bool{}
	for _, p := range local {
		has[p.ID] = true
	}
	for id, at := range r.base.Deleted {
		if !has[id] {
			out[id] = at
		}
	}
	if r.trust {
		for _, id := range r.base.Papers {
			if _, ok := out[id]; !ok && !has[id] {
				out[id] = r.opts.Now()
			}
		}
	}
	return out
}

func (r *run) path(root, rel string) string { return filepath.Join(root, filepath.FromSlash(rel)) }

func hashBytes(b []byte) string {
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

func hashFile(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// still reports whether the file at path is as l says, or missing when l
// is nil.
func still(path string, l *localFile) bool {
	info, err := os.Stat(path)
	if l == nil {
		return errors.Is(err, os.ErrNotExist)
	}
	return err == nil && info.Size() == l.Size && info.ModTime().UnixNano() == l.MTime
}

func randName() string {
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// ---------------------------------------------------------------- planning

type opKind int

const (
	opUpload opKind = iota
	opDownload
	opConflict
	opMergeAnnotations
	opDeleteLocal
	opDeleteRemote
	opForget
	opTouch
)

type op struct {
	kind   opKind
	rel    string
	local  *localFile
	remote *Entry
	// hash is the local file's, when known.
	hash string
	// overwrite is set when an upload replaces a file on the server,
	// which must still be remote.
	overwrite bool
}

func remoteSame(e Entry, b FileState) bool {
	if b.RSize < 0 {
		return false
	}
	if e.ETag != "" && b.ETag != "" {
		return normETag(e.ETag) == b.ETag
	}
	return e.Size == b.RSize && e.Modified.Unix() == b.RMod
}

// planPaper works out what to do with the files of a paper.
func (r *run) planPaper(p library.Paper) ([]op, error) {
	id := p.ID
	names := r.paperFiles[id]
	prefix := id + "/"
	localDir := r.localPapers[id]
	main := prefix + filepath.Base(p.File)
	ann := prefix + library.AnnotationsFile
	var ops []op
	for _, rel := range slices.Sorted(maps.Keys(names)) {
		var o *op
		var err error
		if rel == ann {
			o, err = r.planAnnotations(rel)
		} else {
			o, err = r.planFile(rel, rel == main, localDir, r.tree.dirs[id])
		}
		if err != nil {
			return nil, err
		}
		if o != nil {
			ops = append(ops, *o)
		}
	}
	return ops, nil
}

func (r *run) fileState(rel string) (o *op, hasBase, localChanged, remoteChanged bool, err error) {
	var l *localFile
	if v, ok := r.local[rel]; ok {
		l = &v
	}
	var e *Entry
	if v, ok := r.tree.files[rel]; ok {
		e = &v
	}
	b, hasBase := r.base.Files[rel]
	o = &op{rel: rel, local: l, remote: e}

	if l != nil {
		switch {
		case !hasBase:
			localChanged = true
		case l.Size != b.Size:
			localChanged = true
		case l.MTime == b.MTime && b.Hash != "":
		default:
			h, herr := hashFile(r.path(r.root, rel))
			if herr != nil {
				return nil, false, false, false, herr
			}
			o.hash = h
			localChanged = h != b.Hash
		}
	}
	remoteChanged = e != nil && (!hasBase || !remoteSame(*e, b))
	return o, hasBase, localChanged, remoteChanged, nil
}

func (r *run) planAnnotations(rel string) (*op, error) {
	o, hasBase, localChanged, remoteChanged, err := r.fileState(rel)
	if err != nil {
		return nil, err
	}
	switch {
	case o.local == nil && o.remote == nil:
		if hasBase {
			o.kind = opForget
			return o, nil
		}
		return nil, nil
	case o.remote == nil:
		o.kind = opUpload
		return o, nil
	case o.local == nil:
		o.kind = opDownload
		return o, nil
	case !hasBase:
		o.kind = opMergeAnnotations
	case !localChanged && !remoteChanged:
		if o.local.MTime != r.base.Files[rel].MTime {
			o.kind = opTouch
			return o, nil
		}
		return nil, nil
	case localChanged && !remoteChanged && r.trust:
		o.kind, o.overwrite = opUpload, true
	case !localChanged && remoteChanged:
		o.kind = opDownload
	default:
		o.kind = opMergeAnnotations
	}
	return o, nil
}

func (r *run) planFile(rel string, main, localDir, remoteDir bool) (*op, error) {
	o, hasBase, localChanged, remoteChanged, err := r.fileState(rel)
	if err != nil {
		return nil, err
	}
	l, e := o.local, o.remote

	switch {
	case l == nil && e == nil:
		if hasBase {
			o.kind = opForget
			return o, nil
		}
		return nil, nil
	case e == nil:
		// Only here.
		switch {
		case !hasBase || localChanged:
			o.kind = opUpload
		case r.trust && remoteDir && !main:
			// Deleted on the server since the last sync.
			o.kind = opDeleteLocal
		default:
			// The server lost it, or another library is open here: never
			// delete on that ground.
			o.kind = opUpload
		}
		return o, nil
	case l == nil:
		// Only on the server.
		switch {
		case !hasBase || remoteChanged:
			o.kind = opDownload
		case r.trust && localDir && !main:
			o.kind = opDeleteRemote
		default:
			o.kind = opDownload
		}
		return o, nil
	}
	switch {
	case !hasBase:
		o.kind = opConflict
	case !localChanged && !remoteChanged:
		if l.MTime != r.base.Files[rel].MTime {
			o.kind = opTouch
			return o, nil
		}
		return nil, nil
	case localChanged && !remoteChanged && r.trust:
		o.kind, o.overwrite = opUpload, true
	case !localChanged && remoteChanged:
		o.kind = opDownload
	default:
		o.kind = opConflict
	}
	return o, nil
}

// --------------------------------------------------------------- executing

type uploaded struct {
	rel   string
	local localFile
	hash  string
}

func (r *run) runPaper(id string, ops []op) error {
	var ups []uploaded
	for i := 0; i < len(ops); i++ {
		o := ops[i]
		if err := r.ctx.Err(); err != nil {
			return ErrCanceled
		}
		r.progress(o.rel)
		var err error
		switch o.kind {
		case opUpload:
			var u *uploaded
			u, err = r.upload(id, o)
			if u != nil {
				ups = append(ups, *u)
				r.res.Uploaded++
			}
		case opDownload:
			err = r.download(o)
			if err == nil {
				r.res.Downloaded++
			}
		case opConflict:
			var more []op
			more, err = r.conflict(o)
			ops = append(ops, more...)
			r.total += len(more)
		case opMergeAnnotations:
			var u *uploaded
			u, err = r.mergeAnnotations(id, o)
			if u != nil {
				ups = append(ups, *u)
				r.res.Uploaded++
			}
		case opDeleteLocal:
			err = r.hold(func(root string) error {
				path := r.path(root, o.rel)
				if !still(path, o.local) {
					return errChanged
				}
				if err := os.Remove(path); err != nil {
					return err
				}
				r.res.Deleted++
				return r.forget(o.rel)
			})
		case opDeleteRemote:
			err = r.c.Delete(r.ctx, o.rel, false)
			if err == nil {
				r.res.Deleted++
				err = r.forget(o.rel)
			}
		case opForget:
			err = r.forget(o.rel)
		case opTouch:
			err = r.setBase(o.rel, func(b *FileState) { b.MTime = o.local.MTime })
		}
		if errors.Is(err, errChanged) {
			err = nil
		}
		if err != nil {
			return err
		}
		r.done++
	}
	if len(ups) == 0 {
		return nil
	}
	// What the server now has of the files uploaded, to tell its later
	// changes: one listing of the folder for all of them.
	list, err := r.c.List(r.ctx, id, "1")
	if err != nil {
		return err
	}
	byPath := map[string]Entry{}
	for _, e := range list {
		byPath[e.Path] = e
	}
	return r.st.update(func(s *State) {
		for _, u := range ups {
			fs := FileState{Size: u.local.Size, MTime: u.local.MTime, Hash: u.hash, RSize: -1}
			if e, ok := byPath[u.rel]; ok && e.Size == u.local.Size {
				fs.ETag, fs.RSize, fs.RMod = normETag(e.ETag), e.Size, e.Modified.Unix()
			}
			s.Files[u.rel] = fs
			r.base.Files[u.rel] = fs
		}
	})
}

func (r *run) forget(rel string) error {
	delete(r.base.Files, rel)
	return r.st.update(func(s *State) { delete(s.Files, rel) })
}

func (r *run) setBase(rel string, fn func(b *FileState)) error {
	b := r.base.Files[rel]
	fn(&b)
	r.base.Files[rel] = b
	return r.st.update(func(s *State) { s.Files[rel] = b })
}

// snapshot copies a file of the library to the staging folder, while the
// library is held still, and returns the copy with what it was copied
// from.
func (r *run) snapshot(rel string) (string, localFile, string, error) {
	dest := filepath.Join(r.stage, randName())
	var lf localFile
	var hash string
	err := r.hold(func(root string) error {
		src := r.path(root, rel)
		info, err := os.Stat(src)
		if errors.Is(err, os.ErrNotExist) {
			return errChanged
		}
		if err != nil {
			return err
		}
		in, err := os.Open(src)
		if err != nil {
			return err
		}
		defer in.Close()
		out, err := os.OpenFile(dest, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
		if err != nil {
			return err
		}
		h := sha256.New()
		_, err = io.Copy(io.MultiWriter(out, h), in)
		if cerr := out.Close(); err == nil {
			err = cerr
		}
		lf = localFile{Size: info.Size(), MTime: info.ModTime().UnixNano()}
		hash = hex.EncodeToString(h.Sum(nil))
		return err
	})
	if err != nil {
		_ = os.Remove(dest)
	}
	return dest, lf, hash, err
}

// upload puts a file of the library on the server: in tmp/ first, then
// moved into place. A file the server got meanwhile from elsewhere is left
// for the next sync to compare.
func (r *run) upload(id string, o op) (*uploaded, error) {
	if o.overwrite {
		e, err := r.c.Stat(r.ctx, o.rel)
		switch {
		case IsNotFound(err):
		case err != nil:
			return nil, err
		case o.remote == nil || normETag(e.ETag) != normETag(o.remote.ETag) || e.Size != o.remote.Size:
			return nil, errChanged
		}
	}
	staged, lf, hash, err := r.snapshot(o.rel)
	if err != nil {
		return nil, err
	}
	defer os.Remove(staged)
	f, err := os.Open(staged)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	tmp := tmpDir + "/" + r.base.Device + "-" + randName() + ".part"
	if err := r.c.Put(r.ctx, tmp, f, lf.Size); err != nil {
		_ = r.c.Delete(context.WithoutCancel(r.ctx), tmp, false)
		return nil, err
	}
	if !r.tree.dirs[id] {
		if err := r.c.Mkdir(r.ctx, id); err != nil {
			return nil, err
		}
		r.tree.dirs[id] = true
	}
	if err := r.c.Move(r.ctx, tmp, o.rel); err != nil {
		_ = r.c.Delete(context.WithoutCancel(r.ctx), tmp, false)
		// Whatever the server holds now is compared afresh next time.
		_ = r.forget(o.rel)
		return nil, err
	}
	r.res.Bytes += lf.Size
	return &uploaded{rel: o.rel, local: lf, hash: hash}, nil
}

// fetch downloads a file of the server into the staging folder.
func (r *run) fetch(rel string) (string, string, error) {
	dest := filepath.Join(r.stage, randName())
	out, err := os.OpenFile(dest, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return "", "", err
	}
	h := sha256.New()
	got, err := r.c.Get(r.ctx, rel, io.MultiWriter(out, h))
	if err == nil {
		err = out.Sync()
	}
	if cerr := out.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		_ = os.Remove(dest)
		return "", "", err
	}
	r.res.Bytes += got.Size
	return dest, hex.EncodeToString(h.Sum(nil)), nil
}

// place puts the staged file at dest, replacing what is there at once.
func place(staged, dest string) error {
	if err := os.MkdirAll(filepath.Dir(dest), 0o700); err != nil {
		return err
	}
	if err := fsutil.ReplaceFile(staged, dest); err == nil {
		return nil
	}
	// The library is on another volume than the data folder.
	return fsutil.CopyFile(staged, dest)
}

// download puts the server's copy of a file in the library. The local
// file must not have changed since it was looked at.
func (r *run) download(o op) error {
	staged, hash, err := r.fetch(o.rel)
	if err != nil {
		return err
	}
	defer os.Remove(staged)
	return r.hold(func(root string) error {
		dest := r.path(root, o.rel)
		if !still(dest, o.local) {
			return errChanged
		}
		return r.placeDownload(staged, dest, o.rel, *o.remote, hash)
	})
}

func (r *run) placeDownload(staged, dest, rel string, e Entry, hash string) error {
	if err := place(staged, dest); err != nil {
		return err
	}
	if !e.Modified.IsZero() {
		_ = os.Chtimes(dest, e.Modified, e.Modified)
	}
	info, err := os.Stat(dest)
	if err != nil {
		return err
	}
	fs := FileState{Size: info.Size(), MTime: info.ModTime().UnixNano(), Hash: hash, ETag: normETag(e.ETag), RSize: e.Size, RMod: e.Modified.Unix()}
	r.base.Files[rel] = fs
	return r.st.update(func(s *State) { s.Files[rel] = fs })
}

// cacheFile reports whether a file is only a cache, made again when
// missing, of which no conflict copy is kept.
func cacheFile(rel string) bool {
	name := rel[strings.LastIndexByte(rel, '/')+1:]
	return strings.HasPrefix(name, "text-") && strings.HasSuffix(name, ".json")
}

// ConflictName is the name of the copy of a file kept from a conflict:
// "name (冲突 host 2006-01-02 150405).ext".
func ConflictName(rel, host string, at time.Time) string {
	dir, name := "", rel
	if i := strings.LastIndexByte(rel, '/'); i >= 0 {
		dir, name = rel[:i+1], rel[i+1:]
	}
	ext := filepath.Ext(name)
	if ext == name {
		ext = ""
	}
	host = strings.Map(func(c rune) rune {
		if strings.ContainsRune(`/\:*?"<>|`, c) || c < 32 {
			return '-'
		}
		return c
	}, host)
	return fmt.Sprintf("%s%s (冲突 %s %s)%s", dir, strings.TrimSuffix(name, ext), host, at.Format("2006-01-02 150405"), ext)
}

// freeName returns rel, or rel with a number added, so that it names no
// file here or on the server.
func (r *run) freeName(root, rel string) string {
	ext := filepath.Ext(rel)
	for i := 1; ; i++ {
		name := rel
		if i > 1 {
			name = fmt.Sprintf("%s %d%s", strings.TrimSuffix(rel, ext), i, ext)
		}
		_, here := r.local[name]
		_, there := r.tree.files[name]
		if _, err := os.Lstat(r.path(root, name)); !here && !there && errors.Is(err, os.ErrNotExist) {
			return name
		}
	}
}

// conflict settles a file changed on both sides: the version changed last
// is kept, and the other is kept beside it as a conflict copy, which is
// returned to be uploaded.
func (r *run) conflict(o op) ([]op, error) {
	staged, rhash, err := r.fetch(o.rel)
	if err != nil {
		return nil, err
	}
	defer os.Remove(staged)
	lhash := o.hash
	if lhash == "" {
		if lhash, err = hashFile(r.path(r.root, o.rel)); err != nil {
			return nil, err
		}
	}
	e := *o.remote
	if lhash == rhash {
		// The same on both sides: nothing to do but remember it.
		fs := FileState{Size: o.local.Size, MTime: o.local.MTime, Hash: lhash, ETag: normETag(e.ETag), RSize: e.Size, RMod: e.Modified.Unix()}
		r.base.Files[o.rel] = fs
		return nil, r.st.update(func(s *State) { s.Files[o.rel] = fs })
	}
	keep := !cacheFile(o.rel)
	localAt := time.Unix(0, o.local.MTime)
	var copyRel string
	if e.Modified.After(localAt) {
		// The server's is newer: the local file becomes the copy.
		err = r.hold(func(root string) error {
			dest := r.path(root, o.rel)
			if !still(dest, o.local) {
				return errChanged
			}
			if keep {
				copyRel = r.freeName(root, ConflictName(o.rel, r.opts.Host, localAt))
				if err := os.Rename(dest, r.path(root, copyRel)); err != nil {
					return err
				}
			}
			return r.placeDownload(staged, dest, o.rel, e, rhash)
		})
		if err != nil {
			return nil, err
		}
		r.res.Downloaded++
	} else {
		// The local file is newer: the server's becomes the copy.
		if keep {
			err = r.hold(func(root string) error {
				copyRel = r.freeName(root, ConflictName(o.rel, "远端", e.Modified))
				return place(staged, r.path(root, copyRel))
			})
			if err != nil {
				return nil, err
			}
		}
		up := o
		up.kind, up.overwrite = opUpload, true
		_ = r.forget(o.rel)
		r.res.Conflicts++
		return append(conflictCopy(copyRel), up), nil
	}
	r.res.Conflicts++
	return conflictCopy(copyRel), nil
}

func conflictCopy(rel string) []op {
	if rel == "" {
		return nil
	}
	return []op{{kind: opUpload, rel: rel}}
}

// mergeAnnotations merges local and remote annotations.json item by item so
// highlights and notes added or edited on different devices never overwrite one
// another or produce conflict copies.
func (r *run) mergeAnnotations(id string, o op) (*uploaded, error) {
	staged, rhash, err := r.fetch(o.rel)
	if err != nil {
		return nil, err
	}
	defer os.Remove(staged)
	remoteBytes, err := os.ReadFile(staged)
	if err != nil {
		return nil, err
	}
	remoteFile, err := library.DecodeAnnotations(remoteBytes)
	if err != nil {
		return nil, fmt.Errorf("远端%w", err)
	}

	e := *o.remote
	var needUpload bool
	var uploadStaged string
	var localLF localFile
	var mergedHash string

	err = r.hold(func(root string) error {
		dest := r.path(root, o.rel)
		if !still(dest, o.local) {
			return errChanged
		}
		localBytes, err := os.ReadFile(dest)
		if err != nil {
			return err
		}
		lhash := hashBytes(localBytes)
		if lhash == rhash {
			fs := FileState{Size: o.local.Size, MTime: o.local.MTime, Hash: lhash, ETag: normETag(e.ETag), RSize: e.Size, RMod: e.Modified.Unix()}
			r.base.Files[o.rel] = fs
			return r.st.update(func(s *State) { s.Files[o.rel] = fs })
		}
		localFileData, err := library.DecodeAnnotations(localBytes)
		if err != nil {
			return err
		}
		merged := library.MergeAnnotations(localFileData, remoteFile)
		mergedBytes, err := library.EncodeAnnotations(merged)
		if err != nil {
			return err
		}
		if !bytes.Equal(localBytes, mergedBytes) {
			if err := library.WriteAnnotationsAtomic(dest, mergedBytes); err != nil {
				return err
			}
			r.res.Downloaded++
		}
		info, err := os.Stat(dest)
		if err != nil {
			return err
		}
		localLF = localFile{Size: info.Size(), MTime: info.ModTime().UnixNano()}
		mergedHash = hashBytes(mergedBytes)
		if bytes.Equal(remoteBytes, mergedBytes) {
			fs := FileState{Size: localLF.Size, MTime: localLF.MTime, Hash: mergedHash, ETag: normETag(e.ETag), RSize: e.Size, RMod: e.Modified.Unix()}
			r.base.Files[o.rel] = fs
			return r.st.update(func(s *State) { s.Files[o.rel] = fs })
		}
		uploadStaged = filepath.Join(r.stage, randName())
		if err := os.WriteFile(uploadStaged, mergedBytes, 0o600); err != nil {
			return err
		}
		needUpload = true
		return nil
	})
	if err != nil {
		if uploadStaged != "" {
			_ = os.Remove(uploadStaged)
		}
		return nil, err
	}
	if !needUpload {
		return nil, nil
	}
	defer os.Remove(uploadStaged)

	cur, err := r.c.Stat(r.ctx, o.rel)
	switch {
	case IsNotFound(err):
	case err != nil:
		return nil, err
	case normETag(cur.ETag) != normETag(e.ETag) || cur.Size != e.Size:
		return nil, errChanged
	}
	f, err := os.Open(uploadStaged)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	tmp := tmpDir + "/" + r.base.Device + "-" + randName() + ".part"
	if err := r.c.Put(r.ctx, tmp, f, localLF.Size); err != nil {
		_ = r.c.Delete(context.WithoutCancel(r.ctx), tmp, false)
		return nil, err
	}
	if !r.tree.dirs[id] {
		if err := r.c.Mkdir(r.ctx, id); err != nil {
			return nil, err
		}
		r.tree.dirs[id] = true
	}
	if err := r.c.Move(r.ctx, tmp, o.rel); err != nil {
		_ = r.c.Delete(context.WithoutCancel(r.ctx), tmp, false)
		_ = r.forget(o.rel)
		return nil, err
	}
	r.res.Bytes += localLF.Size
	return &uploaded{rel: o.rel, local: localLF, hash: mergedHash}, nil
}

// ------------------------------------------------------------------- index

// syncIndex merges the index here with the server's and puts the result
// on both sides, returning the IDs of the papers it holds. A paper new
// from the server whose PDF did not arrive is left out here until it does,
// and papers in busy are not removed here.
func (r *run) syncIndex(remoteData []byte, remote []library.Paper, tombs map[string]time.Time, busy map[string]bool) (map[string]bool, error) {
	localTombs := map[string]time.Time{}
	for id, at := range tombs {
		if !busy[id] {
			localTombs[id] = at
		}
	}
	var merged []library.Paper
	before, after, err := r.lib.Commit(func(root string, cur []library.Paper) ([]library.Paper, []string, error) {
		if root != r.root {
			return nil, nil, errMoved
		}
		merged = library.MergeIndex(cur, remote, localTombs)
		has := map[string]bool{}
		for _, p := range cur {
			has[p.ID] = true
		}
		keep := make([]library.Paper, 0, len(merged))
		for _, p := range merged {
			if !has[p.ID] {
				if _, err := os.Stat(filepath.Join(root, p.ID, filepath.Base(p.File))); err != nil {
					continue
				}
			}
			keep = append(keep, p)
		}
		remove := slices.Collect(maps.Keys(localTombs))
		return keep, remove, nil
	})
	if err != nil {
		return nil, err
	}
	r.diff(before, after)
	ids := make([]string, 0, len(after))
	for _, p := range after {
		ids = append(ids, p.ID)
	}
	slices.Sort(ids)
	if err := r.st.update(func(s *State) { s.Papers = ids }); err != nil {
		return nil, err
	}
	live := map[string]bool{}
	for _, p := range merged {
		live[p.ID] = true
	}

	data, err := library.EncodeIndex(merged)
	if err != nil {
		return nil, err
	}
	ref, present := r.tree.files[library.IndexFile]
	for range 3 {
		if present && bytes.Equal(data, remoteData) {
			return live, nil
		}
		// The server's index must still be the one merged with; when
		// another computer replaced it meanwhile, merge with that too.
		e, err := r.c.Stat(r.ctx, library.IndexFile)
		if err != nil && !IsNotFound(err) {
			return nil, err
		}
		if (err == nil) == present && (!present || sameEntry(e, ref)) {
			return live, r.putRootFile(library.IndexFile, data)
		}
		var buf limitedBuffer
		if _, err := r.c.Get(r.ctx, library.IndexFile, &buf); err != nil {
			return nil, err
		}
		other, err := library.DecodeIndex(buf.Bytes())
		if err != nil {
			return nil, fmt.Errorf("远端的%w", err)
		}
		ref, present, remoteData = e, true, buf.Bytes()
		merged = library.MergeIndex(merged, other, tombs)
		for _, p := range merged {
			live[p.ID] = true
		}
		if data, err = library.EncodeIndex(merged); err != nil {
			return nil, err
		}
	}
	return nil, errors.New("远端的文献索引一直在被其他设备修改，请稍后再同步")
}

func sameEntry(a, b Entry) bool {
	if a.ETag != "" && b.ETag != "" {
		return normETag(a.ETag) == normETag(b.ETag)
	}
	return a.Size == b.Size && a.Modified.Equal(b.Modified)
}

// putRootFile puts a file beside the index on the server, through tmp/.
func (r *run) putRootFile(name string, data []byte) error {
	tmp := tmpDir + "/" + r.base.Device + "-" + randName() + ".part"
	if err := r.c.Put(r.ctx, tmp, bytes.NewReader(data), int64(len(data))); err != nil {
		_ = r.c.Delete(context.WithoutCancel(r.ctx), tmp, false)
		return err
	}
	if err := r.c.Move(r.ctx, tmp, name); err != nil {
		_ = r.c.Delete(context.WithoutCancel(r.ctx), tmp, false)
		return err
	}
	e, err := r.c.Stat(r.ctx, name)
	if err != nil {
		return err
	}
	r.tree.files[name] = e
	return r.remember(name, data, e)
}

// putRootFileCAS writes a root file only if the entry still matches the
// snapshot used to merge it. This prevents a concurrent device from being
// silently overwritten when syncing categories or tag colors.
func (r *run) putRootFileCAS(name string, data []byte, ref Entry, present bool) error {
	e, err := r.c.Stat(r.ctx, name)
	if err != nil && !IsNotFound(err) {
		return err
	}
	if (err == nil) != present || present && !sameEntry(e, ref) {
		return errChanged
	}
	return r.putRootFile(name, data)
}

// diff records the papers that changed here.
func (r *run) diff(before, after []library.Paper) {
	old := map[string]library.Paper{}
	for _, p := range before {
		old[p.ID] = p
	}
	now := map[string]bool{}
	for _, p := range after {
		now[p.ID] = true
		prev, ok := old[p.ID]
		if !ok {
			r.res.Changed = append(r.res.Changed, p)
			continue
		}
		a, _ := json.Marshal(prev)
		b, _ := json.Marshal(p)
		if !bytes.Equal(a, b) {
			r.res.Changed = append(r.res.Changed, p)
		}
	}
	for _, p := range before {
		if !now[p.ID] {
			r.res.Removed = append(r.res.Removed, p)
		}
	}
}

// -------------------------------------------------------------- categories

// syncCategories merges the category list here with the server's, name by
// name: a name added on either side is kept, and one removed on either
// side since the last sync is removed.
func (r *run) syncCategories() error {
	ref, present := r.tree.files[library.CategoriesFile]
	remoteData, err := r.rootFile(library.CategoriesFile)
	if err != nil {
		return err
	}
	var remote []string
	if remoteData != nil && json.Unmarshal(remoteData, &remote) != nil {
		remote = nil
	}
	var merged []string
	var exists bool
	err = r.lib.UpdateRootFile(library.CategoriesFile, func(data []byte) ([]byte, error) {
		if r.lib.Root() != r.root {
			return nil, errMoved
		}
		exists = data != nil
		if !exists && remoteData == nil {
			return nil, nil
		}
		var local []string
		if data != nil && json.Unmarshal(data, &local) != nil {
			local = nil
		}
		merged = MergeList(r.base.Categories, local, remote, r.trust)
		if data != nil && slices.Equal(merged, local) {
			return nil, nil
		}
		exists = true
		return json.MarshalIndent(merged, "", "  ")
	})
	if err != nil || !exists {
		return err
	}
	if merged == nil {
		merged = []string{}
	}
	if remoteData != nil && slices.Equal(merged, remote) {
		return r.st.update(func(s *State) { s.Categories = merged })
	}
	data, err := json.MarshalIndent(merged, "", "  ")
	if err != nil {
		return err
	}
	if err := r.putRootFileCAS(library.CategoriesFile, data, ref, present); err != nil {
		return err
	}
	return r.st.update(func(s *State) { s.Categories = merged })
}

// MergeList merges two versions of a list of names that were base at the
// last sync: names removed from either are left out, and the names added
// to remote follow those of local. Without trust in base, nothing counts
// as removed.
func MergeList(base, local, remote []string, trust bool) []string {
	if trust && slices.Equal(local, base) {
		out := make([]string, 0, len(remote))
		for _, n := range remote {
			if !slices.Contains(out, n) {
				out = append(out, n)
			}
		}
		return out
	}
	removed := func(name string, side []string) bool {
		return trust && slices.Contains(base, name) && !slices.Contains(side, name)
	}
	out := []string{}
	for _, n := range local {
		if !removed(n, remote) && !slices.Contains(out, n) {
			out = append(out, n)
		}
	}
	for _, n := range remote {
		if !removed(n, local) && !slices.Contains(out, n) {
			out = append(out, n)
		}
	}
	return out
}

// syncTagColors merges the tag color map here with the server's, key by key:
// a color set or cleared on one side is kept, and conflicts resolve to the
// server's value so every device converges identically.
func (r *run) syncTagColors() error {
	ref, present := r.tree.files[library.TagColorsFile]
	remoteData, err := r.rootFile(library.TagColorsFile)
	if err != nil {
		return err
	}
	var remote map[string]string
	if remoteData != nil && json.Unmarshal(remoteData, &remote) != nil {
		remote = nil
	}
	var merged map[string]string
	var exists bool
	err = r.lib.UpdateRootFile(library.TagColorsFile, func(data []byte) ([]byte, error) {
		if r.lib.Root() != r.root {
			return nil, errMoved
		}
		exists = data != nil
		if !exists && remoteData == nil {
			return nil, nil
		}
		var local map[string]string
		if data != nil && json.Unmarshal(data, &local) != nil {
			local = nil
		}
		merged = MergeMap(r.base.TagColors, local, remote, r.trust)
		if data != nil && maps.Equal(merged, local) {
			return nil, nil
		}
		exists = true
		return json.MarshalIndent(merged, "", "  ")
	})
	if err != nil || !exists {
		return err
	}
	if merged == nil {
		merged = map[string]string{}
	}
	if remoteData != nil && maps.Equal(merged, remote) {
		return r.st.update(func(s *State) { s.TagColors = merged })
	}
	data, err := json.MarshalIndent(merged, "", "  ")
	if err != nil {
		return err
	}
	if err := r.putRootFileCAS(library.TagColorsFile, data, ref, present); err != nil {
		return err
	}
	return r.st.update(func(s *State) { s.TagColors = merged })
}

// MergeMap merges two versions of a string map that were base at the last
// sync: a key changed or removed on one side only takes that side's change;
// when both sides changed the same key differently, remote wins so every
// device merges alike. Without trust in base, nothing counts as removed.
func MergeMap(base, local, remote map[string]string, trust bool) map[string]string {
	keys := map[string]bool{}
	for k := range local {
		keys[k] = true
	}
	for k := range remote {
		keys[k] = true
	}
	out := map[string]string{}
	for k := range keys {
		lv, lok := local[k]
		rv, rok := remote[k]
		bv, bok := base[k]
		if !trust {
			if rok && rv != "" {
				out[k] = rv
			} else if lok && lv != "" {
				out[k] = lv
			}
			continue
		}
		lSame := lok == bok && lv == bv
		rSame := rok == bok && rv == bv
		switch {
		case lSame && !rSame:
			if rok && rv != "" {
				out[k] = rv
			}
		case !lSame && rSame:
			if lok && lv != "" {
				out[k] = lv
			}
		case rok && rv != "":
			out[k] = rv
		case lok && lv != "":
			out[k] = lv
		}
	}
	return out
}
