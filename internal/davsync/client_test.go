package davsync

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestStatUsesFilePathAndMergesPropstats(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "PROPFIND" {
			t.Fatalf("method = %s", r.Method)
		}
		if r.URL.Path != "/library.json" {
			t.Fatalf("path = %q, want file path without trailing slash", r.URL.Path)
		}
		w.Header().Set("Content-Type", "application/xml")
		w.WriteHeader(http.StatusMultiStatus)
		fmt.Fprint(w, `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">
<d:response><d:href>/library.json</d:href>
<d:propstat><d:prop><d:getetag>"abc"</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
<d:propstat><d:prop><d:getcontentlength>17</d:getcontentlength><d:getlastmodified>Tue, 01 Dec 2026 00:00:00 GMT</d:getlastmodified></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
</d:response></d:multistatus>`)
	}))
	defer srv.Close()
	c, err := NewClient(srv.URL, "", "", "")
	if err != nil {
		t.Fatal(err)
	}
	e, err := c.Stat(context.Background(), "library.json")
	if err != nil {
		t.Fatal(err)
	}
	if e.ETag != `"abc"` || e.Size != 17 || e.Dir {
		t.Fatalf("entry = %+v", e)
	}
}
