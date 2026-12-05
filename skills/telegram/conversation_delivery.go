package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/axiom-studio/skills/internal/filepayload"
)

// Thread/topic IDs are opaque to the host. Keep provider topics distinct from
// ordinary message replies; passing a topic ID as reply_to_message_id is wrong.
func telegramDeliveryTarget(request *telegramAdapterRequest) (map[string]interface{}, error) {
	chat := strings.TrimSpace(request.Endpoint.Address)
	if request.Endpoint.InstallationWide && chat == "*" {
		chat = strings.TrimSpace(request.Delivery.ExternalConversationID)
	} else if request.Delivery.ExternalConversationID != "" && request.Delivery.ExternalConversationID != chat {
		return nil, errors.New("Telegram destination does not match its reviewed endpoint")
	}
	if id, err := strconv.ParseInt(chat, 10, 64); err != nil || id == 0 {
		return nil, errors.New("Telegram destination is invalid")
	}
	parameters := map[string]interface{}{"chat_id": chat}
	thread := strings.TrimSpace(request.Delivery.ExternalThreadID)
	if thread == "" {
		return parameters, nil
	}
	kind, value, found := strings.Cut(thread, ":")
	if !found {
		kind = "reply"
		value = thread
	} //1.1.0 persisted thread compatibility
	id, err := strconv.ParseInt(value, 10, 64)
	if err != nil || id < 1 {
		return nil, errors.New("Telegram reply or topic target is invalid")
	}
	switch kind {
	case "reply":
		parameters["reply_parameters"] = map[string]interface{}{"message_id": id}
	case "topic":
		parameters["message_thread_id"] = id
	case "direct-topic":
		parameters["direct_messages_topic_id"] = id
	default:
		return nil, errors.New("Telegram reply or topic target is invalid")
	}
	return parameters, nil
}
func telegramTextChunks(text string) []string {
	text = strings.TrimSpace(text)
	if text == "" || text == "Files saved by the completed action." {
		return nil
	}
	chunks := make([]string, 0)
	current := make([]rune, 0)
	units := 0
	for _, r := range text {
		width := 1
		if utf16.IsSurrogate(r) || r > 0xffff {
			width = 2
		}
		if units+width > 4096 {
			chunks = append(chunks, string(current))
			current = current[:0]
			units = 0
		}
		current = append(current, r)
		units += width
	}
	if len(current) > 0 {
		chunks = append(chunks, string(current))
	}
	return chunks
}
func telegramAcknowledgement(response TelegramResponse, expectedChat string) (string, error) {
	var message struct {
		MessageID int64        `json:"message_id"`
		Chat      telegramChat `json:"chat"`
	}
	if json.Unmarshal(response.Result, &message) != nil || message.MessageID < 1 || message.Chat.ID == 0 {
		return "", errors.New("Telegram did not return a valid message receipt")
	}
	// Host deliveries use an exact numeric chat. An action may use @username;
	// its returned numeric chat becomes authoritative for subsequent operations.
	if !strings.HasPrefix(expectedChat, "@") && strconv.FormatInt(message.Chat.ID, 10) != expectedChat {
		return "", errors.New("Telegram returned a different destination receipt")
	}
	return strconv.FormatInt(message.MessageID, 10), nil
}
func telegramDeliveryResponse(response TelegramResponse, status int, err error) map[string]interface{} {
	if err != nil || status >= 500 {
		return telegramFailedDelivery("delivery_unconfirmed", "Telegram delivery could not be confirmed. It will not be repeated automatically because a message may already have been sent.")
	}
	if !response.OK {
		if status == 429 || response.ErrorCode == 429 {
			delay := time.Duration(response.Parameters.RetryAfter) * time.Second
			if delay <= 0 {
				delay = time.Second
			}
			return telegramRetryDelivery("rate_limited", "Telegram asked the Skill to retry later.", delay)
		}
		if response.Parameters.MigrateToChatID != 0 {
			return telegramFailedDelivery("chat_migrated", "This Telegram group migrated. Reconnect its new chat ID before sending again.")
		}
		return telegramFailedDelivery("telegram_rejected", "Telegram rejected the delivery. Check the bot's access to this chat.")
	}
	return nil
}

// uploadTelegramFile streams one reply file, inline or from its link, to
// Telegram with telegramUpload.
func (a *telegramConversationAdapter) uploadTelegramFile(ctx context.Context, token, method, field string, parameters map[string]interface{}, file telegramDeliveryFile) (TelegramResponse, int, error) {
	body, err := filepayload.Open(ctx, file.File)
	if err != nil {
		return TelegramResponse{}, 0, &telegramFileReadError{err: err}
	}
	defer body.Close()
	return a.telegramUpload(ctx, token, method, field, parameters, file.Name, body)
}

// telegramUnreadableFile is the delivery result of an upload whose file
// could not be read, or nil. Telegram got no whole file, so it is safe to
// retry unless the bytes did not match.
func telegramUnreadableFile(err error) map[string]interface{} {
	var unreadable *telegramFileReadError
	if !errors.As(err, &unreadable) {
		return nil
	}
	if errors.Is(err, filepayload.ErrIntegrity) {
		return telegramFailedDelivery("file_integrity", "A reply file was not sent: "+err.Error()+".")
	}
	return telegramRetryDelivery("file_unavailable", "A reply file could not be read: "+err.Error()+".", time.Second)
}

// editTelegramText replaces a message's text. An edit to the text it already
// shows is a success, so a retried or repeated edit stays idempotent.
func (a *telegramConversationAdapter) editTelegramText(ctx context.Context, token string, request *telegramAdapterRequest, target map[string]interface{}, messageID int64, text string) (string, map[string]interface{}) {
	parameters := map[string]interface{}{"chat_id": target["chat_id"], "message_id": messageID, "text": text}
	if markup, ok := target["reply_markup"]; ok {
		parameters["reply_markup"] = markup
	}
	response, status, err := a.telegramJSON(ctx, token, "editMessageText", parameters)
	if err == nil && status == 400 && strings.Contains(response.Description, "message is not modified") {
		return strconv.FormatInt(messageID, 10), nil
	}
	if failure := telegramDeliveryResponse(response, status, err); failure != nil {
		return "", failure
	}
	receipt, err := telegramAcknowledgement(response, request.Endpoint.Address)
	if err != nil {
		return "", telegramFailedDelivery("delivery_unconfirmed", err.Error())
	}
	return receipt, nil
}

func (a *telegramConversationAdapter) deliverTelegram(ctx context.Context, token string, request *telegramAdapterRequest) (map[string]interface{}, error) {
	parameters, err := telegramDeliveryTarget(request)
	if err != nil {
		return telegramFailedDelivery("invalid_destination", err.Error()), nil
	}
	request.Endpoint.Address = parameters["chat_id"].(string) // Effective copy decoded from the host envelope, never the durable endpoint.
	if review, ok := request.Delivery.Parameters["reviewRequest"].(map[string]interface{}); ok {
		label, _ := review["label"].(string)
		link, _ := review["url"].(string)
		parsed, parseErr := url.Parse(link)
		if (label != "Review approval" && label != "Complete setup") || parseErr != nil || parsed.Scheme != "https" || parsed.Host == "" || parsed.User != nil || strings.Contains(link, token) {
			return telegramFailedDelivery("invalid_review_link", "The Telegram web review link is invalid."), nil
		}
		for key := range parsed.Query() {
			switch strings.ToLower(key) {
			case "token", "access_token", "api_key", "secret", "password":
				return telegramFailedDelivery("invalid_review_link", "The Telegram web review link contains credential parameters."), nil
			}
		}
		presentation, _ := review["presentation"].(map[string]interface{})
		title, _ := presentation["title"].(string)
		if strings.TrimSpace(title) == "" || request.Message == nil {
			return telegramFailedDelivery("invalid_review", "The review description is missing."), nil
		}
		// The kernel's description is the card text, verbatim; the button
		// carries the link. A decided update states its outcome the same way.
		text := []string{strings.TrimSpace(title)}
		lines, _ := presentation["lines"].([]interface{})
		for _, raw := range lines {
			if line, ok := raw.(string); ok && strings.TrimSpace(line) != "" {
				text = append(text, strings.TrimSpace(line))
			}
		}
		message := *request.Message
		message.Content = strings.Join(text, "\n")
		request.Message = &message
		parameters["reply_markup"] = map[string]interface{}{"inline_keyboard": [][]map[string]string{{{"text": label, "url": link}}}}
	}
	operation := request.Delivery.Operation
	if operation == "typing.set" {
		if request.Operation == "lookup" {
			return map[string]interface{}{"status": "unknown"}, nil
		}
		state, _ := request.Delivery.Parameters["state"].(string)
		statusText, hasStatus := request.Delivery.Parameters["status"].(string)
		if active, exists := request.Delivery.Parameters["active"]; (exists && active == false) || state == "active" || state == "suspended" || (state == "" && hasStatus && strings.TrimSpace(statusText) == "") {
			return map[string]interface{}{"outcome": "delivered", "providerMessageId": request.Endpoint.Address + ":typing:" + request.Delivery.ID, "summary": "Telegram typing is no longer renewed."}, nil
		}
		delete(parameters, "reply_parameters")
		delete(parameters, "direct_messages_topic_id")
		parameters["action"] = "typing"
		response, status, err := a.telegramJSON(ctx, token, "sendChatAction", parameters)
		if failure := telegramDeliveryResponse(response, status, err); failure != nil {
			return failure, nil
		}
		return map[string]interface{}{"outcome": "delivered", "providerMessageId": request.Endpoint.Address + ":typing:" + request.Delivery.ID, "summary": "Telegram typing updated."}, nil
	}
	edit := int64(0)
	if operation == "message.update" || operation == "message.delete" {
		if request.Operation == "lookup" && operation == "message.delete" {
			return map[string]interface{}{"status": "unknown"}, nil
		}
		id := strings.TrimSpace(request.Delivery.ProviderMessageID)
		if id == "" {
			id, _ = request.Delivery.Parameters["providerMessageId"].(string)
		}
		var err error
		edit, err = strconv.ParseInt(telegramRawMessageID(id, request.Endpoint.Address), 10, 64)
		if err != nil || edit < 1 {
			return telegramFailedDelivery("invalid_update", "The Telegram message update target is unavailable."), nil
		}
	}
	if operation == "message.delete" {
		response, status, err := a.telegramJSON(ctx, token, "deleteMessage", map[string]interface{}{"chat_id": parameters["chat_id"], "message_id": edit})
		// A message someone already deleted needs no second removal.
		if !(status == 400 && strings.Contains(response.Description, "message to delete not found")) {
			if failure := telegramDeliveryResponse(response, status, err); failure != nil {
				return failure, nil
			}
		}
		return map[string]interface{}{"outcome": "delivered", "providerMessageId": request.Endpoint.Address + ":" + strconv.FormatInt(edit, 10), "summary": "Telegram deleted the message."}, nil
	}
	if operation == "message.update" && len(telegramTextChunks(request.Message.Content)) <= 1 {
		if request.Operation == "lookup" {
			return map[string]interface{}{"status": "unknown"}, nil
		}
		if len(telegramTextChunks(request.Message.Content)) != 1 {
			return telegramFailedDelivery("invalid_update", "A Telegram message update needs text."), nil
		}
		receipt, failure := a.editTelegramText(ctx, token, request, parameters, edit, request.Message.Content)
		if failure != nil {
			return failure, nil
		}
		return map[string]interface{}{"outcome": "delivered", "providerMessageId": request.Endpoint.Address + ":" + receipt, "summary": "Telegram accepted the update."}, nil
	}
	// A longer update edits its first part in place and sends the rest, like a
	// reply split across messages.
	if operation != "message.send" && operation != "message.update" {
		return telegramFailedDelivery("unsupported_operation", "Telegram does not support this delivery operation."), nil
	}
	if len(request.Attachments) > maximumTelegramAttachments {
		return telegramFailedDelivery("attachment_limit", fmt.Sprintf("Telegram sends at most %d files in one reply.", maximumTelegramAttachments)), nil
	}
	for _, file := range request.Attachments {
		if file.ID == "" || file.Name == "" {
			return telegramFailedDelivery("attachment_unavailable", "A Telegram reply file has no id or name."), nil
		}
	}
	texts := telegramTextChunks(request.Message.Content)
	if len(texts) == 0 && len(request.Attachments) == 0 {
		return telegramFailedDelivery("empty_message", "The Telegram reply has no text or files."), nil
	}
	checkpoint, err := telegramCheckpoint(request)
	if err != nil {
		return telegramFailedDelivery("checkpoint_conflict", err.Error()), nil
	}
	receipt := func() string {
		if len(checkpoint.Files) > 0 {
			return checkpoint.Files[len(checkpoint.Files)-1].MessageID
		}
		if len(checkpoint.TextReceipts) > 0 {
			return checkpoint.TextReceipts[len(checkpoint.TextReceipts)-1]
		}
		return ""
	}
	complete := func() bool {
		return len(checkpoint.TextReceipts) == len(texts) && len(checkpoint.Files) == len(request.Attachments)
	}
	if request.Operation == "lookup" {
		if complete() {
			return map[string]interface{}{"status": "found", "providerMessageId": request.Endpoint.Address + ":" + receipt()}, nil
		}
		return map[string]interface{}{"status": "unknown"}, nil
	}
	if !complete() && (request.Delivery.Attempt < 1 || (request.Delivery.Attempt > 1 && checkpoint.SafeRetryAfterAttempt != request.Delivery.Attempt-1)) {
		return telegramProgress(telegramFailedDelivery("delivery_unconfirmed", "A previous Telegram delivery attempt could not be confirmed. It will not be repeated automatically."), checkpoint), nil
	}
	checkpoint.SafeRetryAfterAttempt = 0
	for i := len(checkpoint.TextReceipts); i < len(texts); i++ {
		if i == 0 && edit > 0 {
			id, failure := a.editTelegramText(ctx, token, request, parameters, edit, texts[0])
			if failure != nil {
				if failure["outcome"] == "retry" {
					checkpoint.SafeRetryAfterAttempt = request.Delivery.Attempt
				}
				return telegramProgress(failure, checkpoint), nil
			}
			checkpoint.TextReceipts = append(checkpoint.TextReceipts, id)
			continue
		}
		parameters["text"] = texts[i]
		response, status, err := a.telegramJSON(ctx, token, "sendMessage", parameters)
		delete(parameters, "text")
		if failure := telegramDeliveryResponse(response, status, err); failure != nil {
			if failure["outcome"] == "retry" {
				checkpoint.SafeRetryAfterAttempt = request.Delivery.Attempt
			}
			return telegramProgress(failure, checkpoint), nil
		}
		id, err := telegramAcknowledgement(response, request.Endpoint.Address)
		if err != nil {
			return telegramProgress(telegramFailedDelivery("delivery_unconfirmed", err.Error()), checkpoint), nil
		}
		checkpoint.TextReceipts = append(checkpoint.TextReceipts, id)
	}
	for i := len(checkpoint.Files); i < len(request.Attachments); i++ {
		file := request.Attachments[i]
		method, field := "sendDocument", "document"
		if file.MediaType == "image/png" || file.MediaType == "image/jpeg" || file.MediaType == "image/webp" {
			method = "sendPhoto"
			field = "photo"
		}
		response, status, err := a.uploadTelegramFile(ctx, token, method, field, parameters, file)
		if failure := telegramUnreadableFile(err); failure != nil {
			if failure["outcome"] == "retry" {
				checkpoint.SafeRetryAfterAttempt = request.Delivery.Attempt
			}
			return telegramProgress(failure, checkpoint), nil
		}
		if failure := telegramDeliveryResponse(response, status, err); failure != nil {
			if failure["outcome"] == "retry" {
				checkpoint.SafeRetryAfterAttempt = request.Delivery.Attempt
			}
			return telegramProgress(failure, checkpoint), nil
		}
		id, err := telegramAcknowledgement(response, request.Endpoint.Address)
		if err != nil {
			return telegramProgress(telegramFailedDelivery("delivery_unconfirmed", err.Error()), checkpoint), nil
		}
		checkpoint.Files = append(checkpoint.Files, telegramUploadReceipt{ArtifactID: file.ID, Digest: telegramDigest(file), Name: file.Name, MessageID: id})
	}
	return telegramProgress(map[string]interface{}{"outcome": "delivered", "providerMessageId": request.Endpoint.Address + ":" + receipt(), "summary": "Telegram accepted the reply."}, checkpoint), nil
}
