package filepayload

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func fileOf(data string) File {
	return File{Name: "chart.png", MediaType: "image/png", SizeBytes: int64(len(data)), Digest: fmt.Sprintf("sha256:%x", sha256.Sum256([]byte(data)))}
}

func readAll(t *testing.T, file File) (string, error) {
	t.Helper()
	reader, err := Open(t.Context(), file)
	if err != nil {
		return "", err
	}
	defer reader.Close()
	data, err := io.ReadAll(reader)
	return string(data), err
}

func TestOpenReadsInlineBytes(t *testing.T) {
	file := fileOf("png bytes")
	file.Data = []byte("png bytes")
	if data, err := readAll(t, file); err != nil || data != "png bytes" {
		t.Fatalf("data = %q, %v", data, err)
	}
	file.Data = []byte("png bytez")
	if _, err := Open(t.Context(), file); !errors.Is(err, ErrIntegrity) {
		t.Fatalf("tampered inline bytes: %v", err)
	}
}

func TestOpenStreamsALinkedFile(t *testing.T) {
	body := strings.Repeat("x", 1<<20)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/file":
			io.WriteString(w, body)
		case "/short":
			w.Header().Set("Content-Length", fmt.Sprint(len(body)))
			io.WriteString(w, body[1:])
		case "/other":
			io.WriteString(w, strings.Repeat("y", len(body)))
		default:
			w.WriteHeader(http.StatusForbidden)
		}
	}))
	defer server.Close()
	file := fileOf(body)
	file.URL = server.URL + "/file"
	if data, err := readAll(t, file); err != nil || data != body {
		t.Fatalf("read %d bytes, %v", len(data), err)
	}
	file.URL = server.URL + "/other"
	if _, err := readAll(t, file); !errors.Is(err, ErrIntegrity) {
		t.Fatalf("other bytes: %v", err)
	}
	file.URL = server.URL + "/short"
	if _, err := readAll(t, file); err == nil {
		t.Fatal("a short body was accepted")
	}
	file.URL, file.ExpiresAt = server.URL+"/expired", time.Now().Add(-time.Minute)
	if _, err := Open(t.Context(), file); err == nil || !strings.Contains(err.Error(), "chart.png could not be downloaded: its link expired") {
		t.Fatalf("expired link: %v", err)
	}
}

func TestOpenRefusesAMalformedFile(t *testing.T) {
	both := fileOf("a")
	both.Data, both.URL = []byte("a"), "https://example.com/a"
	neither := fileOf("a")
	badDigest := fileOf("a")
	badDigest.Data, badDigest.Digest = []byte("a"), "md5:00"
	for _, file := range []File{both, neither, badDigest} {
		if _, err := Open(t.Context(), file); err == nil {
			t.Fatalf("opened %#v", file)
		}
	}
}
