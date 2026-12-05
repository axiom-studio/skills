// Package filepayload reads a file the host sends a Skill (openseal
// pkg/filepayload): its bytes inline, or a short-lived link to stream them
// from. A Skill reads a file only through Open, which checks the bytes
// against the file's size and digest either way.
package filepayload

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"hash"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// File is one file the host sends. Exactly one of Data or URL is set.
type File struct {
	Name      string `json:"name"`
	MediaType string `json:"mediaType,omitempty"`
	SizeBytes int64  `json:"sizeBytes"`
	// Digest is "sha256:" and the hex SHA-256 of the bytes.
	Digest    string    `json:"digest"`
	Data      []byte    `json:"data,omitempty"`
	URL       string    `json:"url,omitempty"`
	ExpiresAt time.Time `json:"expiresAt,omitzero"`
}

// ErrIntegrity means the bytes read do not match the file's size or digest;
// reading the file again will not help.
var ErrIntegrity = errors.New("file does not match its size and digest")

// Client fetches linked files. It has no timeout: a large file streams for
// as long as its reader's context allows.
var Client = &http.Client{}

// Open is file's bytes. An inline file is checked before Open returns; a
// linked file is checked as it streams, and the read that ends it returns
// an error wrapping ErrIntegrity when it does not match.
func Open(ctx context.Context, file File) (io.ReadCloser, error) {
	want, err := digest(file)
	if err != nil {
		return nil, err
	}
	if file.URL == "" {
		sum := sha256.Sum256(file.Data)
		if int64(len(file.Data)) != file.SizeBytes || !bytes.Equal(sum[:], want) {
			return nil, fmt.Errorf("%s: %w", file.Name, ErrIntegrity)
		}
		return io.NopCloser(bytes.NewReader(file.Data)), nil
	}
	link, err := url.Parse(file.URL)
	if err != nil || (link.Scheme != "https" && link.Scheme != "http") || link.Host == "" {
		return nil, fmt.Errorf("%s: the download link is invalid", file.Name)
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, file.URL, nil)
	if err != nil {
		return nil, fmt.Errorf("%s: the download link is invalid", file.Name)
	}
	response, err := Client.Do(request)
	if err != nil {
		return nil, fmt.Errorf("%s could not be downloaded", file.Name)
	}
	if response.StatusCode != http.StatusOK {
		response.Body.Close()
		if !file.ExpiresAt.IsZero() && time.Now().After(file.ExpiresAt) {
			return nil, fmt.Errorf("%s could not be downloaded: its link expired", file.Name)
		}
		return nil, fmt.Errorf("%s could not be downloaded (HTTP %d)", file.Name, response.StatusCode)
	}
	if response.ContentLength >= 0 && response.ContentLength != file.SizeBytes {
		response.Body.Close()
		return nil, fmt.Errorf("%s: %w", file.Name, ErrIntegrity)
	}
	return &checkedReader{body: response.Body, name: file.Name, remaining: file.SizeBytes, hash: sha256.New(), want: want}, nil
}

// digest is file's digest as bytes, after checking that file is well formed.
func digest(file File) ([]byte, error) {
	if file.SizeBytes <= 0 || (len(file.Data) > 0) == (file.URL != "") {
		return nil, fmt.Errorf("%s: a file needs a size and exactly one of its bytes or a link", file.Name)
	}
	hexDigest, ok := strings.CutPrefix(file.Digest, "sha256:")
	want, err := hex.DecodeString(hexDigest)
	if !ok || err != nil || len(want) != sha256.Size {
		return nil, fmt.Errorf("%s: the file's digest is invalid", file.Name)
	}
	return want, nil
}

// checkedReader streams a linked file and fails the read that ends it when
// the bytes do not match.
type checkedReader struct {
	body      io.ReadCloser
	name      string
	remaining int64
	hash      hash.Hash
	want      []byte
}

func (r *checkedReader) Read(p []byte) (int, error) {
	n, err := r.body.Read(p)
	r.hash.Write(p[:n])
	r.remaining -= int64(n)
	if r.remaining < 0 {
		return n, fmt.Errorf("%s: %w", r.name, ErrIntegrity)
	}
	if err == io.EOF && (r.remaining != 0 || !bytes.Equal(r.hash.Sum(nil), r.want)) {
		return n, fmt.Errorf("%s: %w", r.name, ErrIntegrity)
	}
	if err != nil && err != io.EOF {
		return n, fmt.Errorf("%s could not be downloaded whole", r.name)
	}
	return n, err
}

func (r *checkedReader) Close() error { return r.body.Close() }
