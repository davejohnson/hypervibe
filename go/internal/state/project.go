package state

import (
	"context"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"maps"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

// Only this projection can cross the command boundary. Saved IDs, commands,
// env vars, plugin options and private recovery information stay out of it.
type RepositorySummary struct {
	BindingsFile bool                 `json:"bindingsFile"`
	Environments []ProjectEnvironment `json:"environments"`
}

type ProjectEnvironment struct {
	Key      string           `json:"key"`
	Name     string           `json:"name"`
	Provider string           `json:"provider"`
	Recorded bool             `json:"recorded"`
	Services []ProjectService `json:"services"`
}

type ProjectService struct {
	Name         string `json:"name"`
	WorkloadKind string `json:"workloadKind"`
	HasServiceID bool   `json:"hasServiceId"`
}

type projectFile struct {
	Version          int                         `json:"version"`
	Project          string                      `json:"project"`
	Primary          string                      `json:"primaryEnvironment"`
	EnvironmentNames map[string]string           `json:"environmentNames"`
	Environments     map[string]environmentInput `json:"environments"`
	OwnerState       *struct {
		Enabled bool `json:"enabled"`
	} `json:"ownerState"`
	Other extraFields `json:",embed"`
}

type environmentInput struct {
	Hosting struct {
		Provider string      `json:"provider"`
		Other    extraFields `json:",embed"`
	} `json:"hosting"`
	Services map[string]serviceInput `json:"services"`
	Other    extraFields             `json:",embed"`
}

type serviceInput struct {
	Kind         string      `json:"workloadKind"`
	Schedule     string      `json:"cronSchedule"`
	StartCommand string      `json:"startCommand"`
	Other        extraFields `json:",embed"`
}

// Only known, unprojected settings may be opaque. A misspelled selector such
// as "servcies" or "worklodKind" must never quietly select a default.
type extraFields map[string]jsontext.Value

func (fields extraFields) only(names string) bool {
	if len(fields) == 0 {
		return true
	}
	allowed := strings.Fields(names)
	for name := range fields {
		if !slices.Contains(allowed, name) {
			return false
		}
	}
	return true
}

type bindingsFile struct {
	Version int    `json:"version"`
	Project string `json:"project"`
	Stamp   *struct {
		WrittenBy    string `json:"writtenBy"`
		OldestReader string `json:"oldestReader"`
	} `json:"hypervibe"`
	Environments map[string]struct {
		Platform *platform `json:"platformBindings"`
	} `json:"environments"`
}

type platform struct {
	Provider string `json:"provider"`
	Services map[string]struct {
		ID    string      `json:"serviceId"`
		Other extraFields `json:",embed"`
	} `json:"services"`
	Other extraFields `json:",embed"`
}

// repo-bindings-file.ts sanitizes keys recursively. Even a service name
// that matches a sensitive, local-only or retired key loses its saved ID.
func (p *platform) hasServiceID(name string) bool {
	return p != nil && p.Services[name].ID != "" && publicBindingKey(name)
}

func publicBindingKey(name string) bool {
	switch name {
	case "trafficOnlyDomainId", "dnsEngine_google-https", "domainHandoff", "domainHandoffRoute",
		"domainHandoffIncoming", "edgeDomain", "directDomain", "directDomainSwitch", "edgeDomainReleased",
		"dnsEngine_edge-domain", "edgeDomainShared", "delegatedEnvBindings", "credentialUpdates",
		"runtimeRollouts", "runtimeObserverCleanup", "delegatedActionsBindings", "repositoryVariableOwnership",
		"githubTransfer", "serviceInstanceCreateHistory", "testInboundEmail", "testInboundRetirement",
		"dnsEngine_test-inbound-email", "hostMoveWake":
		return false
	}
	key := strings.Map(func(r rune) rune {
		if !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9') {
			return -1
		}
		return r
	}, strings.ToLower(name))
	for _, sensitive := range []string{"secret", "token", "password", "connectionstring", "connectionurl", "databaseurl", "privateurl", "privatekey", "apikey"} {
		if strings.Contains(key, sensitive) {
			return false
		}
	}
	return true
}

// Compare release numbers like the TypeScript bindings reader. Pin the last
// tested format independently of the development binary's version.
func (b bindingsFile) readable() bool {
	if b.Stamp == nil {
		return true
	}
	version := regexp.MustCompile(`^[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9.-]+)?$`)
	if !version.MatchString(b.Stamp.WrittenBy) || !version.MatchString(b.Stamp.OldestReader) {
		return false
	}
	release, _, _ := strings.Cut(b.Stamp.OldestReader, "-")
	for i, part := range strings.Split(release, ".") {
		n, err := strconv.ParseUint(part, 10, 32)
		if err != nil {
			return false
		}
		if supported := [...]uint64{0, 1, 55}[i]; n != supported {
			return n < supported
		}
	}
	return true
}

func decodeDocument(raw []byte, dest any) error {
	// A missing member can have a documented default. Explicit null or an
	// empty identifier cannot select it. Opaque subtrees are never interpreted.
	strict := json.UnmarshalFromFunc(func(dec *jsontext.Decoder, target any) error {
		if _, opaque := target.(*jsontext.Value); !opaque && dec.PeekKind() == 'n' {
			return errors.New("null document member")
		}
		if s, ok := target.(*string); ok && dec.PeekKind() == '"' {
			token, err := dec.ReadToken()
			if err != nil {
				return err
			}
			*s = token.String()
			if strings.TrimSpace(*s) == "" {
				return errors.New("empty document member")
			}
			return nil
		}
		return errors.ErrUnsupported
	})
	return json.Unmarshal(raw, dest, json.RejectUnknownMembers(true), json.WithUnmarshalers(strict))
}

func (r *Reader) Project(ctx context.Context, project string) (RepositorySummary, error) {
	specRaw, bindingsRaw, err := readCheckout(ctx)
	if err != nil {
		return RepositorySummary{}, err
	}
	spec, bindings, err := r.decodeProject(project, specRaw, bindingsRaw)
	if err != nil {
		return RepositorySummary{}, err
	}
	return r.summarize(spec, bindings)
}

func (r *Reader) decodeProject(project string, specRaw, bindingsRaw []byte) (projectFile, bindingsFile, error) {
	var spec projectFile
	if err := decodeDocument(specRaw, &spec); err != nil || spec.Version != 1 || spec.Project != project ||
		!r.label(project) || spec.Environments == nil || spec.OwnerState != nil && !spec.OwnerState.Enabled ||
		!spec.Other.only("gitRemoteUrl googleRoutingBudgetUsd databaseServers projectCare runtime devops github collaboration secrets") {
		return projectFile{}, bindingsFile{}, errors.New("incompatible project spec")
	}
	var bindings bindingsFile
	if bindingsRaw != nil {
		if err := decodeDocument(bindingsRaw, &bindings); err != nil || bindings.Version != 1 ||
			bindings.Project != project || bindings.Environments == nil || !bindings.readable() {
			return projectFile{}, bindingsFile{}, errors.New("incompatible repository bindings")
		}
	}
	return spec, bindings, nil
}

func (r *Reader) label(name string) bool {
	return r.SafeScope(name) && !strings.ContainsAny(name, "/#") && name != "constructor" && name != "prototype"
}

func (r *Reader) summarize(spec projectFile, bindings bindingsFile) (RepositorySummary, error) {
	if _, ok := spec.Environments[spec.Primary]; spec.Primary != "" && !ok {
		return RepositorySummary{}, errors.New("missing primary environment")
	}
	// Public names never select stored bindings. A rename leaves keys intact.
	display := regexp.MustCompile(`^[a-z][a-z0-9-]{0,62}$`)
	seen := map[string]bool{}
	for key, name := range spec.EnvironmentNames {
		_, exists := spec.Environments[key]
		_, shadows := spec.Environments[name]
		if !exists || shadows || seen[name] || name == "repository" || !display.MatchString(name) || !r.label(name) {
			return RepositorySummary{}, errors.New("ambiguous environment name")
		}
		seen[name] = true
	}
	for key, saved := range bindings.Environments {
		env, ok := spec.Environments[key]
		if !ok || saved.Platform == nil || saved.Platform.Provider != "" && saved.Platform.Provider != env.Hosting.Provider {
			return RepositorySummary{}, errors.New("incompatible environment bindings")
		}
	}
	summary := RepositorySummary{BindingsFile: bindings.Environments != nil, Environments: []ProjectEnvironment{}}
	provider := regexp.MustCompile(`^[a-z][a-z0-9-]{0,127}$`)
	for _, key := range slices.Sorted(maps.Keys(spec.Environments)) {
		env := spec.Environments[key]
		if !r.label(key) || !provider.MatchString(env.Hosting.Provider) || !r.label(env.Hosting.Provider) ||
			!env.Hosting.Other.only("region allowedRegions managementState gcpProjectId gcpRuntimeSecretGrants engine") ||
			!env.Other.only(`production recaptcha turnstile database billingExport spendWarning alarms alarmEmail backups cache domain
				domainService googleHttpsLoadBalancer domains domainRedirects dns googleDnsZone domainProxy domainTarget edgeDomain
				domainRecreateRevision domainRegistration email webhooks envVars envVarExceptions removeEnvVars envFile deploy
				migrations ios api queues storage dataMigration maintenance payments
				secretRotation runtimeObservation inboundTestEmail messaging autofix`) {
			return RepositorySummary{}, errors.New("unsupported environment")
		}
		saved := bindings.Environments[key].Platform
		entry := ProjectEnvironment{Key: key, Name: key, Provider: env.Hosting.Provider, Recorded: saved != nil, Services: []ProjectService{}}
		if name, ok := spec.EnvironmentNames[key]; ok {
			entry.Name = name
		}
		for _, name := range slices.Sorted(maps.Keys(env.Services)) {
			service := env.Services[name]
			if !r.label(name) || !service.Other.only(`removeEnvVars volume gcpRuntimeIdentity gcpIap gcpIapClients gcpRuntimeAppSecrets
				releaseCommand healthCheckPath timeZone public cpu memory alwaysOn minInstances maxInstances concurrency
				mode workerPaused onDemand databaseEnvAliases extensions`) {
				return RepositorySummary{}, errors.New("unsupported service")
			}
			switch service.Kind {
			case "":
				service.Kind = "web"
			case "web", "worker":
			case "cron":
				if service.Schedule == "" || service.StartCommand == "" {
					return RepositorySummary{}, errors.New("incomplete cron service")
				}
			default:
				return RepositorySummary{}, errors.New("unknown service kind")
			}
			entry.Services = append(entry.Services, ProjectService{name, service.Kind, saved.hasServiceID(name)})
		}
		summary.Environments = append(summary.Environments, entry)
	}
	return summary, nil
}
