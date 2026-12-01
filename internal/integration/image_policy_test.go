package integration

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

// Check the actual published definitions, including skills with hand-authored
// manifests. An immutable release tag must identify the exact definition
// version; existing mutable installers may retain their declared latest tag.
func TestPublishedSkillImagesUseDeclaredTags(t *testing.T) {
	paths, err := filepath.Glob("../../skills/*/skill.yaml")
	if err != nil || len(paths) == 0 {
		t.Fatalf("find published manifests: %v", err)
	}
	for _, path := range paths {
		t.Run(filepath.Base(filepath.Dir(path)), func(t *testing.T) {
			raw, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			var manifest struct {
				Definition struct {
					Version    string `yaml:"version"`
					Installers []struct {
						Kind    string `yaml:"kind"`
						Package string `yaml:"package"`
					} `yaml:"installers"`
				} `yaml:"definition"`
			}
			if err := yaml.Unmarshal(raw, &manifest); err != nil {
				t.Fatal(err)
			}
			if manifest.Definition.Version == "latest" {
				t.Fatal("contract version must remain explicit")
			}
			for _, installer := range manifest.Definition.Installers {
				if installer.Kind == "oci" && !strings.HasSuffix(installer.Package, ":latest") && !strings.HasSuffix(installer.Package, ":"+manifest.Definition.Version) {
					t.Errorf("OCI installer %q must use its exact definition version or declared :latest", installer.Package)
				}
			}
		})
	}
}

// Generated images name the exact runtime release. A moving tag can lag a
// version bump, and the host then seals the old build under the new version.
func TestGeneratedSkillImagesUseRuntimeVersion(t *testing.T) {
	for _, transport := range []string{"api"} {
		manifest, err := BaseManifest(transport, "Skill instructions")
		if err != nil {
			t.Fatal(err)
		}
		definition := manifest["definition"].(map[string]interface{})
		installer := definition["installers"].([]interface{})[0].(map[string]interface{})
		if installer["package"] != "axiomstudio/skill-"+transport+":"+RuntimeVersion {
			t.Fatalf("%s generated installer: %v", transport, installer)
		}
	}
	compiled, err := Compile(fixture())
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(compiled["manifest"].(string), "package: axiomstudio/skill-api:"+RuntimeVersion+"\n") {
		t.Fatal("compiled integration installer must use the exact runtime version")
	}
}
