package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/axiom-studio/skills/internal/filepayload"
)

// filesPerShare is how many files one Slack message shares. Slack documents
// no limit but fails completeUploadExternal past about 14 files, so a reply
// with more files shares them in several messages in its thread, the text
// with the first ones.
const filesPerShare = 10

type conversationFile struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	MediaType string `json:"mediaType,omitempty"`
	SizeBytes int64  `json:"sizeBytes"`
}

// deliveryFile is one file a reply shares, by the artifact it is. Its bytes
// are read only through filepayload.Open.
type deliveryFile struct {
	ID string `json:"id"`
	filepayload.File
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
// after lookup and before any download. Status is supplied, unavailable or
// missing_scope; data is set only when supplied.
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
	data, err := io.ReadAll(download.Body)
	if err != nil {
		return file, nil, "", errors.New("Slack file download interrupted")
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
	DeliveryID string              `json:"deliveryId"`
	Channel    string              `json:"channel"`
	Thread     string              `json:"thread"`
	Files      []slackUploadedFile `json:"files"`
	// Shared counts the files, from the start, already shared in Slack.
	Shared int `json:"shared,omitempty"`
	// Receipt is the timestamp of the message with the reply's text, once
	// files.info has confirmed it.
	Receipt string `json:"receipt,omitempty"`
	// CompletionAttempted marks an unconfirmed share of the files after Shared.
	CompletionAttempted bool `json:"completionAttempted,omitempty"`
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
		if json.Unmarshal(encoded, &checkpoint) != nil || checkpoint.DeliveryID != envelope.Delivery.ID || checkpoint.Channel != envelope.Endpoint.Address || checkpoint.Thread != envelope.Delivery.ExternalThreadID || len(checkpoint.Files) > len(envelope.Attachments) || checkpoint.Shared < 0 || checkpoint.Shared > len(checkpoint.Files) || (checkpoint.CompletionAttempted && len(checkpoint.Files) != len(envelope.Attachments)) {
			return checkpoint, errors.New("Slack upload checkpoint drifted")
		}
		for i, file := range checkpoint.Files {
			source := envelope.Attachments[i]
			if file.ArtifactID != source.ID || file.Digest != checkpointDigest(source) || file.Title != source.Name || file.FileID == "" {
				return checkpoint, errors.New("Slack upload checkpoint drifted")
			}
		}
	}
	return checkpoint, nil
}

// checkpointDigest is the hex SHA-256 a checkpoint records for file.
func checkpointDigest(file deliveryFile) string {
	return strings.TrimPrefix(file.Digest, "sha256:")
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
	status, receipt := a.sharedInThread(ctx, token, checkpoint, checkpoint.Files)
	if status != "found" {
		return map[string]interface{}{"status": status}, nil
	}
	return map[string]interface{}{"status": "found", "providerMessageId": receipt}, nil
}

// sharedInThread reports whether every file is shared in the checkpoint's
// thread: "found" with the first file's message timestamp, "not_found", or
// "unknown" when Slack could not say.
func (a *slackAdapter) sharedInThread(ctx context.Context, token string, checkpoint slackUploadCheckpoint, files []slackUploadedFile) (string, string) {
	receipt := ""
	for i, uploaded := range files {
		raw, status, _, err := a.slackJSON(ctx, token, http.MethodGet, "/files.info", url.Values{"file": {uploaded.FileID}}, nil)
		var response slackFileResponse
		if err != nil || status != http.StatusOK || json.Unmarshal(raw, &response) != nil || !response.OK || response.File.ID != uploaded.FileID {
			return "unknown", ""
		}
		timestamp, found := fileShareTimestamp(response.File, checkpoint.Channel, checkpoint.Thread)
		if !found {
			return "not_found", ""
		}
		if i == 0 {
			receipt = timestamp
		}
	}
	return "found", receipt
}
func (a *slackAdapter) deliverFiles(ctx context.Context, token string, envelope *adapterEnvelope) (map[string]interface{}, error) {
	checkpoint, err := uploadCheckpoint(envelope)
	if err != nil {
		return nil, err
	}
	for _, file := range envelope.Attachments {
		if file.ID == "" || file.Name == "" {
			return failedDelivery("invalid_file", "A reply file has no id or name."), nil
		}
	}
	if len(checkpoint.Files) < len(envelope.Attachments) {
		for _, file := range envelope.Attachments[len(checkpoint.Files):] {
			fileID, failure := a.uploadDeliveryFile(ctx, token, file)
			if failure != nil && failure.Retry {
				result := fileRetry(checkpoint, failure.Code)
				result["summary"] = failure.Summary
				return result, nil
			}
			if failure != nil {
				return failedDelivery(failure.Code, failure.Summary), nil
			}
			checkpoint.Files = append(checkpoint.Files, slackUploadedFile{ArtifactID: file.ID, Digest: checkpointDigest(file), FileID: fileID, Title: file.Name})
		}
		// Persist IDs before making any file visible. Retries reuse these uploads.
		return fileRetry(checkpoint, "file_upload_ready"), nil
	}
	for checkpoint.Shared < len(checkpoint.Files) {
		batch := checkpoint.Files[checkpoint.Shared:min(checkpoint.Shared+filesPerShare, len(checkpoint.Files))]
		// A batch may already be shared by an attempt that ended before its
		// progress was saved; sharing it again would post it twice.
		// files.info cannot read a file before it is shared, so anything but
		// "found" means the batch still needs sharing.
		if status, timestamp := a.sharedInThread(ctx, token, checkpoint, batch); status == "found" {
			if checkpoint.Shared == 0 {
				checkpoint.Receipt = timestamp
			}
			checkpoint.Shared += len(batch)
			checkpoint.CompletionAttempted = false
			continue
		}
		// An uploaded file need not be visible to files.info right after
		// completion, and completeUploadExternal is a one-time operation on
		// these file IDs, so an unconfirmed share waits for confirmation.
		if checkpoint.CompletionAttempted {
			return fileRetry(checkpoint, "confirmation_pending"), nil
		}
		comment := ""
		if checkpoint.Shared == 0 {
			comment = fileMessageText(envelope)
		}
		if result, done := a.shareBatch(ctx, token, &checkpoint, batch, comment); done {
			return result, nil
		}
	}
	receipt := checkpoint.Receipt
	if receipt == "" {
		receipt = "file:" + checkpoint.Files[0].FileID
	}
	return map[string]interface{}{"outcome": "delivered", "providerMessageId": receipt}, nil
}

// shareBatch shares one batch of uploaded files in the thread. It advances
// checkpoint.Shared on success; otherwise done is true and result is the
// delivery outcome to return.
func (a *slackAdapter) shareBatch(ctx context.Context, token string, checkpoint *slackUploadCheckpoint, batch []slackUploadedFile, comment string) (map[string]interface{}, bool) {
	raw, status, retryAfter, err := a.completeUploadExternal(ctx, token, batch, checkpoint.Channel, checkpoint.Thread, comment)
	if status == http.StatusTooManyRequests {
		result := fileRetry(*checkpoint, "rate_limited")
		if retryAfter > 0 {
			result["retryAfterMs"] = retryAfter.Milliseconds()
		}
		return result, true
	}
	checkpoint.CompletionAttempted = true
	var response slackFileResponse
	if err != nil || status >= 500 || json.Unmarshal(raw, &response) != nil {
		return fileRetry(*checkpoint, "confirmation_pending"), true
	}
	if !response.OK {
		if response.Error == "ratelimited" {
			checkpoint.CompletionAttempted = false
			result := fileRetry(*checkpoint, safeSlackError(response.Error))
			if retryAfter > 0 {
				result["retryAfterMs"] = retryAfter.Milliseconds()
			}
			return result, true
		}
		if transientSlackError(response.Error) {
			return fileRetry(*checkpoint, "confirmation_pending"), true
		}
		result := failedDelivery(safeSlackError(response.Error), "Slack rejected the file share request.")
		result["progress"] = map[string]interface{}{"slackFiles": *checkpoint}
		return result, true
	}
	checkpoint.Shared += len(batch)
	checkpoint.CompletionAttempted = false
	return nil, false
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

// uploadDeliveryFile streams one reply file, inline or from its link, to
// Slack with uploadFileExternal. A file that cannot be read says so; one
// whose bytes do not match fails for good, any other is retried.
func (a *slackAdapter) uploadDeliveryFile(ctx context.Context, token string, file deliveryFile) (string, *slackUploadFailure) {
	body, err := filepayload.Open(ctx, file.File)
	if err != nil {
		return "", unreadableFile(err)
	}
	defer body.Close()
	return a.uploadFileExternal(ctx, token, file.Name, file.SizeBytes, body)
}

// unreadableFile is the failure of a file whose bytes could not be read.
func unreadableFile(err error) *slackUploadFailure {
	if errors.Is(err, filepayload.ErrIntegrity) {
		return &slackUploadFailure{Code: "file_integrity", Summary: "A reply file was not sent: " + err.Error() + "."}
	}
	return &slackUploadFailure{Code: "file_unavailable", Summary: "A reply file could not be read: " + err.Error() + ".", Retry: true}
}

// readRecorder keeps the error a request body's read ended with, so a
// failed upload can tell a file it could not read from Slack failing.
type readRecorder struct {
	reader io.Reader
	err    error
}

func (r *readRecorder) Read(p []byte) (int, error) {
	n, err := r.reader.Read(p)
	if err != nil && err != io.EOF {
		r.err = err
	}
	return n, err
}

// uploadFileExternal streams one file's size bytes from body to Slack
// without sharing it anywhere yet, and returns its file ID for
// files.completeUploadExternal.
func (a *slackAdapter) uploadFileExternal(ctx context.Context, token, name string, size int64, body io.Reader) (string, *slackUploadFailure) {
	unavailable := &slackUploadFailure{Code: "slack_unavailable", Summary: "Slack file upload is temporarily unavailable.", Retry: true}
	raw, status, _, err := a.slackJSON(ctx, token, http.MethodPost, "/files.getUploadURLExternal", nil, url.Values{"filename": {name}, "length": {strconv.FormatInt(size, 10)}})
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
	recorder := &readRecorder{reader: body}
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, response.UploadURL, recorder)
	req.ContentLength = size
	req.Header.Set("Content-Type", "application/octet-stream")
	client := *a.client
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	uploaded, err := client.Do(req)
	if recorder.err != nil {
		if uploaded != nil {
			uploaded.Body.Close()
		}
		return "", unreadableFile(recorder.err)
	}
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
