package platformtests

import (
	"os"
	"reflect"
	"sort"
	"testing"

	"github.com/axiom-studio/openseal/pkg/skill"
)

// These tests decode the checked-in skill.yaml files with OpenSeal's own
// strict loader, so a field the platform does not know fails here before
// the catalog sync drops the listing.

func decodeSkillManifest(t *testing.T, name string) *skill.Definition {
	t.Helper()
	data, err := os.ReadFile("../../skills/" + name + "/skill.yaml")
	if err != nil {
		t.Fatal(err)
	}
	manifest, err := skill.DecodeManifestYAML(data)
	if err != nil {
		t.Fatalf("%s: %v", name, err)
	}
	definition := skill.Definition(manifest.Definition)
	return &definition
}

func TestGoogleWorkspaceIsASignInApp(t *testing.T) {
	definition := decodeSkillManifest(t, "google-workspace")
	app, ok := skill.AppOf(definition)
	if !ok {
		t.Fatal("Google Workspace is not an app")
	}
	if app.Connect() != skill.AppConnectSignIn || app.Account != nil {
		t.Fatalf("connect = %s, want sign-in", app.Connect())
	}
	if app.SignIn.Kind != "google_access_token" || app.SignIn.Requirement.Provider != "google" || app.SignIn.Requirement.Subject != "user" {
		t.Fatalf("sign-in = %+v", app.SignIn)
	}
	seen := map[string]bool{}
	var scopes []string
	for _, action := range definition.Actions {
		for _, requirement := range action.Credentials {
			for _, scope := range requirement.OAuth2.Scopes {
				if !seen[scope] {
					seen[scope] = true
					scopes = append(scopes, scope)
				}
			}
		}
	}
	sort.Strings(scopes)
	if !reflect.DeepEqual(app.SignIn.Requirement.Scopes, scopes) {
		t.Fatalf("scopes = %v, want the actions' union %v", app.SignIn.Requirement.Scopes, scopes)
	}
}

func TestChannelSkillsAreNotApps(t *testing.T) {
	for _, name := range []string{"slack", "telegram"} {
		if _, ok := skill.AppOf(decodeSkillManifest(t, name)); ok {
			t.Fatalf("%s is an app; a channel's account belongs to an Agent", name)
		}
	}
}
