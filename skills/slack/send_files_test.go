package main

import (
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"reflect"
	"strings"
	"testing"

	"github.com/axiom-studio/skills.sdk/executor"
)

func dataURL(mediaType, content string) string {
	return "data:" + mediaType + ";base64," + base64.StdEncoding.EncodeToString([]byte(content))
}

func sendSlackFiles(t *testing.T, channel string, files []interface{}) (*executor.StepResult, error) {
	t.Helper()
	previousDelay := sendFileShareDelay
	sendFileShareDelay = 0
	t.Cleanup(func() { sendFileShareDelay = previousDelay })
	return (&SlackSendMessageExecutor{}).Execute(t.Context(), &executor.StepDefinition{Config: map[string]interface{}{
		"channel": channel, "message": "Here is the chart", "threadTs": "100.000001", "files": files,
	}}, slackBindingResolver{bindings: map[string]interface{}{slackBotTokenCredential: "xoxb-send"}})
}

// slackUploadFixture serves the upload endpoints. Files named in reject are
// refused by files.getUploadURLExternal with that error.
type slackUploadFixture struct {
	paths     []string
	uploads   map[string]string
	completed map[string]interface{}
	shareTS   string
	reject    map[string]string
	complete  func(http.ResponseWriter)
}

func newSlackUploadFixture(t *testing.T) *slackUploadFixture {
	t.Helper()
	fixture := &slackUploadFixture{uploads: map[string]string{}, reject: map[string]string{}, shareTS: "101.000001"}
	slackActionHTTPFixture(t, func(response http.ResponseWriter, request *http.Request) {
		fixture.paths = append(fixture.paths, request.URL.Path)
		if request.Header.Get("Authorization") != "Bearer xoxb-send" && !strings.HasPrefix(request.URL.Path, "/upload/") {
			t.Errorf("%s did not use the bound connection", request.URL.Path)
		}
		switch {
		case request.URL.Path == "/conversations.open":
			_ = request.ParseForm()
			if request.Form.Get("users") != "U123" {
				t.Errorf("opened DM with %v", request.Form)
			}
			_ = json.NewEncoder(response).Encode(map[string]interface{}{"ok": true, "channel": map[string]interface{}{"id": "D456"}})
		case request.URL.Path == "/files.getUploadURLExternal":
			_ = request.ParseForm()
			name := request.Form.Get("filename")
			if code := fixture.reject[name]; code != "" {
				_ = json.NewEncoder(response).Encode(map[string]interface{}{"ok": false, "error": code})
				return
			}
			id := "F" + strings.ToUpper(strings.TrimSuffix(name, ".png"))
			_ = json.NewEncoder(response).Encode(map[string]interface{}{"ok": true, "upload_url": "https://slack.test/upload/" + id, "file_id": id})
		case strings.HasPrefix(request.URL.Path, "/upload/"):
			body, _ := io.ReadAll(request.Body)
			fixture.uploads[strings.TrimPrefix(request.URL.Path, "/upload/")] = string(body)
		case request.URL.Path == "/files.completeUploadExternal":
			_ = json.NewDecoder(request.Body).Decode(&fixture.completed)
			if fixture.complete != nil {
				fixture.complete(response)
				return
			}
			_, _ = response.Write([]byte(`{"ok":true}`))
		case request.URL.Path == "/files.info":
			channel, _ := fixture.completed["channel_id"].(string)
			_ = json.NewEncoder(response).Encode(map[string]interface{}{"ok": true, "file": map[string]interface{}{
				"id":     request.URL.Query().Get("file"),
				"shares": map[string]interface{}{"private": map[string]interface{}{channel: []map[string]string{{"ts": fixture.shareTS, "thread_ts": "100.000001"}}}},
			}})
		default:
			t.Errorf("unexpected provider request: %s", request.URL.Path)
			http.Error(response, "unexpected", http.StatusBadRequest)
		}
	})
	return fixture
}

func TestSlackSendMessageSharesFilesInOnePost(t *testing.T) {
	fixture := newSlackUploadFixture(t)
	fixture.reject["huge.png"] = "file_too_large"
	result, err := sendSlackFiles(t, "C123", []interface{}{
		map[string]interface{}{"name": "chart.png", "content": dataURL("image/png", "png-bytes")},
		map[string]interface{}{"name": "huge.png", "content": dataURL("image/png", "big")},
		map[string]interface{}{"name": "notes.txt", "content": "not a data url"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if fixture.uploads["FCHART"] != "png-bytes" || len(fixture.uploads) != 1 {
		t.Fatalf("uploads = %v", fixture.uploads)
	}
	if fixture.completed["channel_id"] != "C123" || fixture.completed["thread_ts"] != "100.000001" || fixture.completed["initial_comment"] != "Here is the chart" {
		t.Fatalf("completion = %v", fixture.completed)
	}
	if shared, _ := json.Marshal(fixture.completed["files"]); string(shared) != `[{"id":"FCHART","title":"chart.png"}]` {
		t.Fatalf("shared files = %s", shared)
	}
	output := result.Output
	if output["success"] != true || output["channel"] != "C123" || output["timestamp"] != "101.000001" {
		t.Fatalf("receipt = %#v", output)
	}
	if !reflect.DeepEqual(output["files"], []sentFile{{Name: "chart.png", FileID: "FCHART"}}) {
		t.Fatalf("files = %#v", output["files"])
	}
	failed, _ := output["failedFiles"].([]failedFile)
	if len(failed) != 2 || failed[0].Name != "notes.txt" || failed[1].Name != "huge.png" || !strings.Contains(failed[1].Error, "file_too_large") {
		t.Fatalf("failed files = %#v", output["failedFiles"])
	}
}

func TestSlackSendMessageOpensDMForFilesToUser(t *testing.T) {
	fixture := newSlackUploadFixture(t)
	result, err := sendSlackFiles(t, "U123", []interface{}{map[string]interface{}{"name": "chart.png", "content": dataURL("image/png", "png")}})
	if err != nil {
		t.Fatal(err)
	}
	if fixture.completed["channel_id"] != "D456" || result.Output["channel"] != "D456" {
		t.Fatalf("completion = %v, receipt = %v", fixture.completed, result.Output)
	}
	want := []string{"/conversations.open", "/files.getUploadURLExternal", "/upload/FCHART", "/files.completeUploadExternal", "/files.info"}
	if !reflect.DeepEqual(fixture.paths, want) {
		t.Fatalf("provider requests = %v, want %v", fixture.paths, want)
	}
}

func TestSlackSendMessageFilesFailures(t *testing.T) {
	chart := []interface{}{map[string]interface{}{"name": "chart.png", "content": dataURL("image/png", "png")}}
	for _, test := range []struct {
		name     string
		files    []interface{}
		setup    func(*slackUploadFixture)
		want     string
		maxPaths int
	}{
		{name: "missing files:write", files: chart, setup: func(f *slackUploadFixture) { f.reject["chart.png"] = "missing_scope" }, want: "files:write"},
		{name: "no readable file", files: []interface{}{map[string]interface{}{"name": "a.png", "content": "AAAA"}}, want: "no file could be sent"},
		{name: "path in name", files: []interface{}{map[string]interface{}{"name": "images/a.png", "content": dataURL("image/png", "png")}}, want: "files[0].name"},
		{name: "rejected share", files: chart, setup: func(f *slackUploadFixture) {
			f.complete = func(w http.ResponseWriter) { _, _ = w.Write([]byte(`{"ok":false,"error":"not_in_channel"}`)) }
		}, want: "not_in_channel"},
		{name: "ambiguous share", files: chart, setup: func(f *slackUploadFixture) {
			f.complete = func(w http.ResponseWriter) { w.WriteHeader(http.StatusInternalServerError) }
		}, want: "before sending them again"},
		{name: "share not visible", files: chart, setup: func(f *slackUploadFixture) { f.shareTS = "" }, want: "do not send them again"},
	} {
		t.Run(test.name, func(t *testing.T) {
			fixture := newSlackUploadFixture(t)
			if test.setup != nil {
				test.setup(fixture)
			}
			result, err := sendSlackFiles(t, "C123", test.files)
			if err == nil || result != nil || !strings.Contains(err.Error(), test.want) {
				t.Fatalf("result = %#v, error = %v, want %q", result, err, test.want)
			}
		})
	}
}

func TestSlackSendMessageWithoutFilesPostsText(t *testing.T) {
	var paths []string
	slackActionHTTPFixture(t, func(response http.ResponseWriter, request *http.Request) {
		paths = append(paths, request.URL.Path)
		_, _ = response.Write([]byte(`{"ok":true,"channel":"C123","ts":"101.000001"}`))
	})
	result, err := (&SlackSendMessageExecutor{}).Execute(t.Context(), &executor.StepDefinition{Config: map[string]interface{}{
		"channel": "C123", "message": "hi", "files": []interface{}{},
	}}, slackBindingResolver{bindings: map[string]interface{}{slackBotTokenCredential: "xoxb-send"}})
	if err != nil || result.Output["timestamp"] != "101.000001" || !reflect.DeepEqual(paths, []string{"/chat.postMessage"}) {
		t.Fatalf("result = %#v, error = %v, paths = %v", result, err, paths)
	}
}
