package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/axiom-studio/skills.sdk/executor"
)

const (
	// maximumSendFiles bounds the files one slack-send-message shares in one post.
	maximumSendFiles = 10
	// maximumSendFileBytes matches the largest file the host hands a tool.
	maximumSendFileBytes = executor.MaxFileBytes
	// sendFileTransferTimeout bounds each Slack request of a send with files,
	// which includes uploading a file's bytes.
	sendFileTransferTimeout = 5 * time.Minute
)

// Slack shares a completed upload a moment after files.completeUploadExternal
// returns; the post's timestamp is read from files.info once it is there.
var (
	sendFileShareAttempts = 6
	sendFileShareDelay    = 500 * time.Millisecond
)

// sendFile is one file of slack-send-message. The host puts the chat file's
// content into content as a data URL; name is what Slack shows.
type sendFile struct {
	Name string
	Data []byte
}

type sentFile struct {
	Name   string `json:"name"`
	FileID string `json:"fileId"`
}

type failedFile struct {
	Name  string `json:"name"`
	Error string `json:"error"`
}

// sendFilesInput reads the files input. Files whose content cannot be read
// are reported, not sent; a malformed list fails the whole call.
func sendFilesInput(config map[string]interface{}) ([]sendFile, []failedFile, error) {
	raw, ok := config["files"]
	if !ok || raw == nil {
		return nil, nil, nil
	}
	items, ok := raw.([]interface{})
	if !ok {
		return nil, nil, errors.New("files must be a list of {name, content}")
	}
	if len(items) > maximumSendFiles {
		return nil, nil, fmt.Errorf("at most %d files can be sent in one message", maximumSendFiles)
	}
	var files []sendFile
	var failed []failedFile
	for index, item := range items {
		object, _ := item.(map[string]interface{})
		name := strings.TrimSpace(getString(object, "name"))
		if name == "" || strings.ContainsAny(name, "/\\\r\n") {
			return nil, nil, fmt.Errorf("files[%d].name must be a file name such as chart.png", index)
		}
		data, err := decodeDataURL(getString(object, "content"))
		switch {
		case err != nil:
			failed = append(failed, failedFile{Name: name, Error: "the file's content could not be read: " + err.Error()})
		case len(data) == 0:
			failed = append(failed, failedFile{Name: name, Error: "the file is empty"})
		case int64(len(data)) > maximumSendFileBytes:
			failed = append(failed, failedFile{Name: name, Error: fmt.Sprintf("the file is larger than %d MB", maximumSendFileBytes>>20)})
		default:
			files = append(files, sendFile{Name: name, Data: data})
		}
	}
	return files, failed, nil
}

// decodeDataURL reads the base64 data URL the host puts in place of a
// {"$file": path} argument.
func decodeDataURL(value string) ([]byte, error) {
	rest, ok := strings.CutPrefix(strings.TrimSpace(value), "data:")
	if !ok {
		return nil, errors.New("pass the chat file as {\"$file\": \"<path>\"}")
	}
	header, body, found := strings.Cut(rest, ",")
	if !found || !strings.HasSuffix(header, ";base64") {
		return nil, errors.New("not a base64 data URL")
	}
	data, err := base64.StdEncoding.DecodeString(body)
	if err != nil {
		return nil, errors.New("not valid base64")
	}
	return data, nil
}

// sendMessageWithFiles uploads files and shares them in one post in channel
// (inside threadTs when given), with text as the post's message. A file
// Slack refuses is reported in the output and the rest are still sent.
func sendMessageWithFiles(ctx context.Context, token, channel, threadTs, text string, files []sendFile, failed []failedFile) (*executor.StepResult, error) {
	if len(files) == 0 {
		return nil, fmt.Errorf("no file could be sent: %s", describeFailedFiles(failed))
	}
	baseURL := slackBaseURL
	if strings.TrimSpace(slackBaseURLOverride) != "" {
		baseURL = slackBaseURLOverride
	}
	client := *slackHTTPClient
	client.Timeout = sendFileTransferTimeout
	adapter := newSlackAdapter("", baseURL, &client)

	channelID, err := sendFilesConversation(ctx, adapter, token, channel)
	if err != nil {
		return nil, err
	}
	var uploaded []slackUploadedFile
	for _, file := range files {
		fileID, failure := adapter.uploadFileExternal(ctx, token, file.Name, file.Data)
		if failure != nil && failure.Code == "missing_scope" {
			return nil, fmt.Errorf("the Slack app needs the files:write bot scope to send files; add it to the app's bot scopes and reinstall the app once")
		}
		if failure != nil {
			failed = append(failed, failedFile{Name: file.Name, Error: failure.Summary + " (" + failure.Code + ")"})
			continue
		}
		uploaded = append(uploaded, slackUploadedFile{FileID: fileID, Title: file.Name})
	}
	if len(uploaded) == 0 {
		return nil, fmt.Errorf("no file could be sent: %s", describeFailedFiles(failed))
	}

	raw, status, _, err := adapter.completeUploadExternal(ctx, token, uploaded, channelID, threadTs, text)
	var response slackFileResponse
	if err != nil || status >= 500 || json.Unmarshal(raw, &response) != nil {
		return nil, fmt.Errorf("Slack did not confirm whether the files were shared in %s; read the conversation before sending them again", channelID)
	}
	if !response.OK {
		return nil, fmt.Errorf("Slack did not share the files: %s", safeSlackError(response.Error))
	}

	timestamp, err := sharedFileTimestamp(ctx, adapter, token, uploaded[0].FileID, channelID, threadTs)
	if err != nil {
		return nil, err
	}
	sent := make([]sentFile, 0, len(uploaded))
	for _, file := range uploaded {
		sent = append(sent, sentFile{Name: file.Title, FileID: file.FileID})
	}
	output := map[string]interface{}{
		"success":   true,
		"channel":   channelID,
		"timestamp": timestamp,
		"message":   "Message sent successfully",
		"files":     sent,
	}
	if len(failed) > 0 {
		output["failedFiles"] = failed
		output["message"] = fmt.Sprintf("Message sent with %d of %d files", len(sent), len(sent)+len(failed))
	}
	return &executor.StepResult{Output: output}, nil
}

// sendFilesConversation is the conversation ID files are shared in. Unlike
// chat.postMessage, files.completeUploadExternal takes no user ID, so a DM
// to a user is opened first.
func sendFilesConversation(ctx context.Context, adapter *slackAdapter, token, channel string) (string, error) {
	recipient, err := resolveSlackMessageRecipient(ctx, token, channel)
	if err != nil {
		return "", fmt.Errorf("failed to resolve channel: %w", err)
	}
	if !slackRecipientUserID.MatchString(recipient) {
		return recipient, nil
	}
	raw, status, _, err := adapter.slackJSON(ctx, token, http.MethodPost, "/conversations.open", nil, url.Values{"users": {recipient}})
	var response slackConversationResponse
	if err != nil || status >= 400 || json.Unmarshal(raw, &response) != nil {
		return "", errors.New("Slack could not open the direct message to send files")
	}
	if !response.OK {
		if response.Error == "missing_scope" {
			return "", errors.New("the Slack app needs the im:write bot scope to send files to a user; add it and reinstall the app once, or send to the DM's conversation ID (D...)")
		}
		return "", fmt.Errorf("Slack could not open the direct message: %s", safeSlackError(response.Error))
	}
	id, _ := response.Channel["id"].(string)
	if !slackConversationID.MatchString(id) {
		return "", errors.New("Slack did not return a valid direct message conversation")
	}
	return id, nil
}

// sharedFileTimestamp is the timestamp of the post that shared fileID in
// channel. The files are already shared when this runs, so a missing
// timestamp is reported as such, never as a failed send.
func sharedFileTimestamp(ctx context.Context, adapter *slackAdapter, token, fileID, channel, thread string) (string, error) {
	for attempt := 0; attempt < sendFileShareAttempts; attempt++ {
		if attempt > 0 {
			select {
			case <-ctx.Done():
				return "", fmt.Errorf("the files were shared in %s but Slack did not report the post's timestamp; do not send them again", channel)
			case <-time.After(sendFileShareDelay):
			}
		}
		raw, status, _, err := adapter.slackJSON(ctx, token, http.MethodGet, "/files.info", url.Values{"file": {fileID}}, nil)
		var response slackFileResponse
		if err != nil || status != http.StatusOK || json.Unmarshal(raw, &response) != nil {
			continue
		}
		if !response.OK && response.Error == "missing_scope" {
			return "", fmt.Errorf("the files were shared in %s, but reading the post's timestamp needs the files:read bot scope; do not send them again", channel)
		}
		if timestamp, found := fileShareTimestamp(response.File, channel, thread); found && slackHistoryTimestamp.MatchString(timestamp) {
			return timestamp, nil
		}
	}
	return "", fmt.Errorf("the files were shared in %s but Slack did not report the post's timestamp yet; do not send them again", channel)
}

func describeFailedFiles(failed []failedFile) string {
	parts := make([]string, 0, len(failed))
	for _, file := range failed {
		parts = append(parts, file.Name+": "+file.Error)
	}
	return strings.Join(parts, "; ")
}
