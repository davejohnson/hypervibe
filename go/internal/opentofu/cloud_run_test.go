package opentofu

import (
	"bytes"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"slices"
	"strings"
	"testing"

	"github.com/davejohnson/hypervibe/go/internal/planner/cloudrun"
)

const example = `{
 "format_version":"1.2","terraform_version":"1.13.9","errored":false,
 "resource_changes":[{
  "address":"google_cloud_run_v2_service.web","mode":"managed","name":"web",
  "type":"google_cloud_run_v2_service","provider_name":"registry.opentofu.org/hashicorp/google",
  "change":{
    "actions":["update"],
    "before":{"project":"demo-project","location":"us-central1","name":"app","iap_enabled":false,"labels":{"stage":"private-before"}},
    "after":{"project":"demo-project","location":"us-central1","name":"app","iap_enabled":true,"labels":{"stage":"private-after"}},
    "before_sensitive":false,"after_sensitive":{"labels":{"stage":true},"iap_enabled":true},
    "after_unknown":{"template":[{"scaling":true}]}
  }
 }]
}`

func target() cloudrun.InspectionScope {
	return cloudrun.InspectionScope{Project: "demo-project", Region: "us-central1", Services: map[string]string{service + ".web": "app"}}
}

func TestCloudRunUnknownScaling(t *testing.T) {
	parsed, err := parseCloudRun(target(), []byte(example))
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(parsed, []byte("private-")) || bytes.Contains(parsed, []byte("Google sign-in required")) {
		t.Fatal("sensitive value disclosed")
	}
	var result struct {
		Changes []observation `json:"changes"`
	}
	if json.Unmarshal(parsed, &result) != nil || len(result.Changes) != 1 || !result.Changes[0].Sensitive {
		t.Fatal("missing sensitivity mark")
	}
	resources := jsontext.Value(`{"google_cloud_run_v2_service.web":{"kind":"service","actionId":"service:web","name":"web","billable":true,"costAttributes":["template.*.scaling.*.min_instance_count"]}}`)
	input, err := json.Marshal(map[string]jsontext.Value{"parsed": parsed, "resources": resources})
	if err != nil {
		t.Fatal(err)
	}
	preview, err := cloudrun.Preview(input)
	if err != nil || len(preview.Actions) != 1 {
		t.Fatalf("preview: %v", err)
	}
	a := preview.Actions[0]
	if !a.Billable || !a.RequiresConfirm || !slices.Contains(a.Fields, service+".template.0.scaling") ||
		!slices.Equal(a.Access, []cloudrun.Access{{Field: service + ".web.iap_enabled", From: "existing access rule", To: "access rule changed, details not reviewed"}}) {
		t.Fatal("unknown scaling or hidden sign-in change lost")
	}
}

func TestCloudRunRejectsUnverifiedOutput(t *testing.T) {
	for _, tc := range []struct{ name, old, new string }{
		{"errored", `"errored":false`, `"errored":true`},
		{"missing status", `"errored":false,`, ""},
		{"ambiguous", `"errored":false`, `"errored":true,"errored":false`},
		{"format", `"1.2"`, `"2.0"`},
		{"engine", `"1.13.9"`, `"1.13.8"`},
		{"provider", "hashicorp/google", "different/google"},
		{"data", `"managed"`, `"data"`},
		{"state move", `"mode":`, `"previous_address":"another","mode":`},
		{"deposed", `"mode":`, `"deposed":"old","mode":`},
		{"import", `"actions":`, `"importing":{"id":"new"},"actions":`},
		{"forget", `"update"`, `"forget"`},
		{"wrong prior project", `"demo-project"`, `"other-project"`},
		{"different new region", `"after":{"project":"demo-project","location":"us-central1"`, `"after":{"project":"demo-project","location":"elsewhere"`},
		{"other service", `"app"`, `"other"`},
		{"wrong prior id", `"before":{`, `"before":{"id":"projects/other-project/locations/us-central1/services/app",`},
		{"wrong new id", `"after":{`, `"after":{"id":"projects/demo-project/locations/us-central1/services/other",`},
		{"unknown service", `"after_unknown":{`, `"after_unknown":{"name":true,`},
		{"invalid mask", `"stage":true`, `"stage":"private-mask"`},
		{"missing mask", `"before_sensitive":false,`, ""},
		{"different address", `"google_cloud_run_v2_service.web"`, `"google_cloud_run_v2_service.other"`},
		{"invalid root mask", `"before_sensitive":false`, `"before_sensitive":[]`},
		{"invalid identity mask", `"before_sensitive":false`, `"before_sensitive":{"project":{}}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			raw := strings.Replace(example, tc.old, tc.new, 1)
			if raw == example || !jsontext.Value(raw).IsValid() && tc.name != "ambiguous" {
				t.Fatal("invalid test setup")
			}
			result, err := parseCloudRun(target(), []byte(raw))
			if err == nil || len(result) > 0 || strings.Contains(err.Error(), "private-") {
				t.Fatal("unverified output crossed the inspection boundary")
			}
		})
	}
}

func TestCloudRunPublicGrant(t *testing.T) {
	const grant = `{"format_version":"1.2","terraform_version":"1.13.9","errored":false,
		"resource_changes":[{"address":"google_cloud_run_v2_service_iam_member.web_public",
		"type":"google_cloud_run_v2_service_iam_member","name":"web_public","mode":"managed",
		"provider_name":"registry.opentofu.org/hashicorp/google",
		"change":{"actions":["create"],"before":null,"after":{
		  "name":"app","location":"us-central1","project":"demo-project",
		  "member":"allUsers","role":"roles/run.invoker","condition":[]},
		  "before_sensitive":false,"after_sensitive":{"condition":[]},"after_unknown":{"id":true}}}]}`
	scope := target()
	scope.Services = map[string]string{invoker + ".web_public": "app"}
	if _, err := parseCloudRun(scope, []byte(grant)); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ name, old, new string }{
		{"wrong role", "roles/run.invoker", "roles/run.admin"},
		{"other member", "allUsers", "allAuthenticatedUsers"},
		{"masked member", `"after_sensitive":{`, `"after_sensitive":{"member":true,`},
		{"unknown role", `"after_unknown":{`, `"after_unknown":{"role":true,`},
		{"condition", `"condition":[]`, `"condition":[{"title":"limited"}]`},
		{"unknown condition", `"after_unknown":{`, `"after_unknown":{"condition":true,`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			raw := strings.Replace(grant, tc.old, tc.new, 1)
			if raw == grant || !jsontext.Value(raw).IsValid() {
				t.Fatal("invalid test setup")
			}
			if _, err := parseCloudRun(scope, []byte(raw)); err == nil {
				t.Fatal("accepted an unverified public grant")
			}
		})
	}
}

func TestCloudRunInvokerMasks(t *testing.T) {
	raw := strings.NewReplacer(service+".web", invoker+".web_public", `"web"`, `"web_public"`, `"`+service+`"`, `"`+invoker+`"`,
		`"iap_enabled":false`, `"member":"allAuthenticatedUsers","role":"roles/run.invoker"`,
		`"iap_enabled":true`, `"member":"allUsers","role":"roles/run.invoker"`).Replace(example)
	raw = strings.Replace(raw, `"after_sensitive":{"labels":{"stage":true},"member":"allUsers","role":"roles/run.invoker"}`, `"after_sensitive":{"member":true}`, 1)
	scope := target()
	scope.Services = map[string]string{invoker + ".web_public": "app"}
	parsed, err := parseCloudRun(scope, []byte(raw))
	if err == nil || len(parsed) != 0 {
		t.Fatal("masked IAM update passed as a verified public grant")
	}
}
