package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

const maximumSlackFileBytes = 3 << 20

type conversationFile struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	MediaType string `json:"mediaType,omitempty"`
	SizeBytes int64  `json:"sizeBytes"`
}
type conversationFileContent struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	MediaType string `json:"mediaType,omitempty"`
	Data      []byte `json:"data,omitempty"`
	Status    string `json:"status,omitempty"`
}
type slackFile struct {
	ID         string                                 `json:"id"`
	Name       string                                 `json:"name"`
	MediaType  string                                 `json:"mimetype"`
	Size       int64                                  `json:"size"`
	PrivateURL string                                 `json:"url_private_download"`
	PreviewURL string                                 `json:"url_private"`
	Shares     map[string]map[string][]slackFileShare `json:"shares"`
	Channels   []string                               `json:"channels"`
	Groups     []string                               `json:"groups"`
	IMs        []string                               `json:"ims"`
}
type slackFileShare struct {
	Timestamp       string `json:"ts"`
	ThreadTimestamp string `json:"thread_ts"`
}
type slackFileResponse struct {
	OK        bool      `json:"ok"`
	Error     string    `json:"error"`
	File      slackFile `json:"file"`
	UploadURL string    `json:"upload_url"`
	FileID    string    `json:"file_id"`
}

func normalizedSlackFiles(files []slackFile) []conversationFile {
	var result []conversationFile
	seen := map[string]bool{}
	for _, file := range files {
		if file.ID == "" || seen[file.ID] || len(result) >= 8 {
			continue
		}
		seen[file.ID] = true
		name := file.Name
		if name == "" {
			name = file.ID
		}
		mediaType := file.MediaType
		if mediaType == "" {
			mediaType = "application/octet-stream"
		}
		result = append(result, conversationFile{ID: file.ID, Name: name, MediaType: mediaType, SizeBytes: file.Size})
	}
	return result
}

// Signed event descriptors contain no private URLs; resolve them only with the
// exact bound installation's bot token inside the background inbox worker.
func (a *slackAdapter) readAttachment(ctx context.Context, token string, envelope *adapterEnvelope) (map[string]interface{}, error) {
	if envelope.Attachment == nil || envelope.Event == nil || envelope.Endpoint == nil || envelope.Event.ExternalConversationID != envelope.Endpoint.Address {
		return nil, errors.New("Slack attachment origin is invalid")
	}
	file := envelope.Attachment
	present := false
	for _, candidate := range envelope.Event.Attachments {
		present = present || candidate == *file
	}
	if !present || file.ID == "" {
		return nil, errors.New("Slack attachment was not in the verified event")
	}
	result := map[string]interface{}{"id": file.ID, "status": "unavailable"}
	provider, data, status, err := a.downloadFile(ctx, token, file.ID, nil)
	if err != nil {
		return nil, err
	}
	result["status"] = status
	if status != "supplied" {
		return result, nil
	}
	result["data"] = data
	result["name"] = file.Name
	result["mediaType"] = firstNonEmpty(provider.MediaType, file.MediaType, "application/octet-stream")
	return result, nil
}

// downloadFile resolves a file with files.info and downloads its private URL
// with the bot token, only from Slack file hosts. allow may reject the file
// after lookup and before any download. Status is supplied, unavailable,
// missing_scope or size_limit; data is set only when supplied.
func (a *slackAdapter) downloadFile(ctx context.Context, token, fileID string, allow func(slackFile) error) (slackFile, []byte, string, error) {
	raw, status, _, err := a.slackJSON(ctx, token, http.MethodGet, "/files.info", url.Values{"file": {fileID}}, nil)
	if err != nil || status == 429 || status >= 500 {
		return slackFile{}, nil, "", errors.New("Slack file lookup temporarily unavailable")
	}
	var response slackFileResponse
	if json.Unmarshal(raw, &response) != nil {
		return slackFile{}, nil, "", errors.New("Slack file lookup invalid")
	}
	if !response.OK {
		if response.Error == "missing_scope" {
			return slackFile{}, nil, "missing_scope", nil
		}
		return slackFile{}, nil, "unavailable", nil
	}
	file := response.File
	if file.ID != fileID {
		return slackFile{}, nil, "", errors.New("Slack returned a different file")
	}
	if allow != nil {
		if err := allow(file); err != nil {
			return file, nil, "", err
		}
	}
	if file.Size > maximumSlackFileBytes {
		return file, nil, "size_limit", nil
	}
	link := firstNonEmpty(file.PrivateURL, file.PreviewURL)
	if !a.allowedFileURL(link) {
		return file, nil, "unavailable", nil
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, link, nil)
	if err != nil {
		return file, nil, "unavailable", nil
	}
	request.Header.Set("Authorization", "Bearer "+token)
	client := *a.client
	client.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		if len(via) >= 5 || !a.allowedFileURL(req.URL.String()) {
			return errors.New("invalid Slack file redirect")
		}
		req.Header.Set("Authorization", "Bearer "+token)
		return nil
	}
	download, err := client.Do(request)
	if err != nil {
		return file, nil, "", errors.New("Slack file download temporarily unavailable")
	}
	defer download.Body.Close()
	if download.StatusCode == 429 || download.StatusCode >= 500 {
		return file, nil, "", errors.New("Slack file download temporarily unavailable")
	}
	if download.StatusCode != http.StatusOK {
		return file, nil, "unavailable", nil
	}
	data, err := io.ReadAll(io.LimitReader(download.Body, maximumSlackFileBytes+1))
	if err != nil {
		return file, nil, "", errors.New("Slack file download interrupted")
	}
	if len(data) > maximumSlackFileBytes {
		return file, nil, "size_limit", nil
	}
	if len(data) == 0 {
		return file, nil, "unavailable", nil
	}
	return file, data, "supplied", nil
}
func (a *slackAdapter) allowedFileURL(value string) bool {
	parsed, err := url.Parse(value)
	if err != nil || parsed.User != nil || parsed.Host == "" {
		return false
	}
	// Custom base URLs are injected only by the host/test harness, never by events.
	base, _ := url.Parse(a.baseURL)
	if base != nil && base.Hostname() != "slack.com" && parsed.Host == base.Host && parsed.Scheme == base.Scheme {
		return true
	}
	host := strings.ToLower(parsed.Hostname())
	return parsed.Scheme == "https" && (parsed.Port() == "" || parsed.Port() == "443") && (host == "slack.com" || strings.HasSuffix(host, ".slack.com") || host == "slack-files.com" || strings.HasSuffix(host, ".slack-files.com"))
}

type slackUploadCheckpoint struct {
	DeliveryID          string              `json:"deliveryId"`
	Channel             string              `json:"channel"`
	Thread              string              `json:"thread"`
	Files               []slackUploadedFile `json:"files"`
	CompletionAttempted bool                `json:"completionAttempted,omitempty"`
}
type slackUploadedFile struct {
	ArtifactID string `json:"artifactId"`
	Digest     string `json:"digest"`
	FileID     string `json:"fileId"`
	Title      string `json:"title"`
}

func uploadCheckpoint(envelope *adapterEnvelope) (slackUploadCheckpoint, error) {
	checkpoint := slackUploadCheckpoint{DeliveryID: envelope.Delivery.ID, Channel: envelope.Endpoint.Address, Thread: envelope.Delivery.ExternalThreadID}
	if raw, ok := envelope.Delivery.Progress["slackFiles"]; ok {
		encoded, _ := json.Marshal(raw)
		if json.Unmarshal(encoded, &checkpoint) != nil || checkpoint.DeliveryID != envelope.Delivery.ID || checkpoint.Channel != envelope.Endpoint.Address || checkpoint.Thread != envelope.Delivery.ExternalThreadID || len(checkpoint.Files) > len(envelope.Attachments) || (checkpoint.CompletionAttempted && len(checkpoint.Files) != len(envelope.Attachments)) {
			return checkpoint, errors.New("Slack upload checkpoint drifted")
		}
		for i, file := range checkpoint.Files {
			source := envelope.Attachments[i]
			if file.ArtifactID != source.ID || file.Digest != fmt.Sprintf("%x", sha256.Sum256(source.Data)) || file.Title != source.Name || file.FileID == "" {
				return checkpoint, errors.New("Slack upload checkpoint drifted")
			}
		}
	}
	return checkpoint, nil
}
func fileRetry(checkpoint slackUploadCheckpoint, code string) map[string]interface{} {
	result := retryDelivery(code, "Slack file delivery is pending.", time.Second)
	result["progress"] = map[string]interface{}{"slackFiles": checkpoint}
	return result
}
func (a *slackAdapter) lookupFileDelivery(ctx context.Context, token string, envelope *adapterEnvelope) (map[string]interface{}, error) {
	checkpoint, err := uploadCheckpoint(envelope)
	if err != nil {
		return nil, err
	}
	if len(checkpoint.Files) != len(envelope.Attachments) {
		return map[string]interface{}{"status": "not_found"}, nil
	}
	receipt := ""
	for _, uploaded := range checkpoint.Files {
		raw, status, _, err := a.slackJSON(ctx, token, http.MethodGet, "/files.info", url.Values{"file": {uploaded.FileID}}, nil)
		var response slackFileResponse
		if err != nil || status != http.StatusOK || json.Unmarshal(raw, &response) != nil || !response.OK || response.File.ID != uploaded.FileID {
			return map[string]interface{}{"status": "unknown"}, nil
		}
		timestamp, found := fileShareTimestamp(response.File, checkpoint.Channel, checkpoint.Thread)
		if !found {
			return map[string]interface{}{"status": "not_found"}, nil
		}
		receipt = timestamp
	}
	return map[string]interface{}{"status": "found", "providerMessageId": receipt}, nil
}
func (a *slackAdapter) deliverFiles(ctx context.Context, token string, envelope *adapterEnvelope) (map[string]interface{}, error) {
	if len(envelope.Attachments) > 8 {
		return failedDelivery("size_limit", "Too many files for Slack."), nil
	}
	checkpoint, err := uploadCheckpoint(envelope)
	if err != nil {
		return nil, err
	}
	size := 0
	for _, file := range envelope.Attachments {
		size += len(file.Data)
		if file.ID == "" || file.Name == "" || len(file.Data) == 0 || size > maximumSlackFileBytes {
			return failedDelivery("size_limit", "Slack attachments exceed the supported size."), nil
		}
	}
	if len(checkpoint.Files) < len(envelope.Attachments) {
		for _, file := range envelope.Attachments[len(checkpoint.Files):] {
			fileID, failure := a.uploadFileExternal(ctx, token, file.Name, file.Data)
			if failure != nil && failure.Retry {
				return fileRetry(checkpoint, failure.Code), nil
			}
			if failure != nil {
				return failedDelivery(failure.Code, failure.Summary), nil
			}
			checkpoint.Files = append(checkpoint.Files, slackUploadedFile{ArtifactID: file.ID, Digest: fmt.Sprintf("%x", sha256.Sum256(file.Data)), FileID: fileID, Title: file.Name})
		}
		// Persist IDs before making any file visible. Retries reuse these uploads.
		return fileRetry(checkpoint, "file_upload_ready"), nil
	}
	lookup, err := a.lookupFileDelivery(ctx, token, envelope)
	if err != nil {
		return nil, err
	}
	if lookup["status"] == "found" {
		return map[string]interface{}{"outcome": "delivered", "providerMessageId": lookup["providerMessageId"]}, nil
	}
	// An uploaded file need not be visible to files.info before completion.
	// Only a previous ambiguous completion needs confirmation before proceeding:
	// completeUploadExternal is a one-time operation on these exact file IDs.
	if checkpoint.CompletionAttempted {
		return fileRetry(checkpoint, "confirmation_pending"), nil
	}
	raw, status, retryAfter, err := a.completeUploadExternal(ctx, token, checkpoint.Files, checkpoint.Channel, checkpoint.Thread, fileMessageText(envelope))
	if status == http.StatusTooManyRequests {
		result := fileRetry(checkpoint, "rate_limited")
		if retryAfter > 0 {
			result["retryAfterMs"] = retryAfter.Milliseconds()
		}
		return result, nil
	}
	checkpoint.CompletionAttempted = true
	var response slackFileResponse
	if err != nil || status >= 500 || json.Unmarshal(raw, &response) != nil {
		return fileRetry(checkpoint, "confirmation_pending"), nil
	}
	if !response.OK {
		if response.Error == "ratelimited" {
			checkpoint.CompletionAttempted = false
			result := fileRetry(checkpoint, safeSlackError(response.Error))
			if retryAfter > 0 {
				result["retryAfterMs"] = retryAfter.Milliseconds()
			}
			return result, nil
		}
		if transientSlackError(response.Error) {
			return fileRetry(checkpoint, "confirmation_pending"), nil
		}
		result := failedDelivery(safeSlackError(response.Error), "Slack rejected the file share request.")
		result["progress"] = map[string]interface{}{"slackFiles": checkpoint}
		return result, nil
	}
	return map[string]interface{}{"outcome": "delivered", "providerMessageId": "file:" + checkpoint.Files[0].FileID}, nil
}

// fileMessageText introduces shared files. A file share cannot carry the
// visual's blocks, so a visual reads as its fallback text there.
func fileMessageText(envelope *adapterEnvelope) string {
	if len(envelope.Visuals) > 0 {
		return slackVisualText(envelope.Message.Content, envelope.Visuals)
	}
	return markdownToSlack(envelope.Message.Content)
}

// slackUploadFailure is why one file could not be uploaded. Retry marks a
// failure that may pass on a later attempt; Summary is safe to show.
type slackUploadFailure struct {
	Code    string
	Summary string
	Retry   bool
}

// uploadFileExternal uploads one file's bytes to Slack without sharing it
// anywhere yet, and returns its file ID for files.completeUploadExternal.
func (a *slackAdapter) uploadFileExternal(ctx context.Context, token, name string, data []byte) (string, *slackUploadFailure) {
	unavailable := &slackUploadFailure{Code: "slack_unavailable", Summary: "Slack file upload is temporarily unavailable.", Retry: true}
	raw, status, _, err := a.slackJSON(ctx, token, http.MethodPost, "/files.getUploadURLExternal", nil, url.Values{"filename": {name}, "length": {strconv.Itoa(len(data))}})
	var response slackFileResponse
	if err != nil || status == 429 || status >= 500 {
		return "", unavailable
	}
	if json.Unmarshal(raw, &response) != nil {
		return "", unavailable
	}
	if !response.OK {
		if response.Error == "missing_scope" {
			return "", &slackUploadFailure{Code: "missing_scope", Summary: "Slack requires files:write to send attachments."}
		}
		if transientSlackError(response.Error) {
			return "", &slackUploadFailure{Code: safeSlackError(response.Error), Summary: "Slack file upload is temporarily unavailable.", Retry: true}
		}
		return "", &slackUploadFailure{Code: safeSlackError(response.Error), Summary: "Slack rejected the file upload request."}
	}
	if !a.allowedFileURL(response.UploadURL) || response.FileID == "" {
		return "", &slackUploadFailure{Code: "invalid_response", Summary: "Slack returned an invalid file upload target."}
	}
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, response.UploadURL, bytes.NewReader(data))
	req.Header.Set("Content-Type", "application/octet-stream")
	client := *a.client
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	uploaded, err := client.Do(req)
	if err != nil {
		return "", unavailable
	}
	io.Copy(io.Discard, io.LimitReader(uploaded.Body, 4096))
	uploaded.Body.Close()
	if uploaded.StatusCode < 200 || uploaded.StatusCode >= 300 {
		return "", unavailable
	}
	return response.FileID, nil
}

// completeUploadExternal shares uploaded files in one channel or thread as a
// single message with comment as its text. It is a one-time operation on
// these file IDs.
func (a *slackAdapter) completeUploadExternal(ctx context.Context, token string, uploaded []slackUploadedFile, channel, thread, comment string) ([]byte, int, time.Duration, error) {
	files := make([]map[string]string, 0, len(uploaded))
	for _, file := range uploaded {
		files = append(files, map[string]string{"id": file.FileID, "title": file.Title})
	}
	return a.slackJSON(ctx, token, http.MethodPost, "/files.completeUploadExternal", nil, map[string]interface{}{"files": files, "channel_id": channel, "thread_ts": thread, "initial_comment": comment})
}

// fileShareTimestamp is the timestamp of the message that shared file in
// channel, inside thread when one is given.
func fileShareTimestamp(file slackFile, channel, thread string) (string, bool) {
	timestamp, found := "", false
	for _, visibility := range file.Shares {
		for _, share := range visibility[channel] {
			if share.Timestamp != "" && (thread == "" || share.ThreadTimestamp == thread || share.Timestamp == thread) {
				timestamp, found = share.Timestamp, true
			}
		}
	}
	return timestamp, found
}
