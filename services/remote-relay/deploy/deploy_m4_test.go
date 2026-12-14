package deploy

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/freebuddy/freebuddy/services/remote-relay/internal/config"
)

func TestM4ComposeOverrideContract(t *testing.T) {
	override := readFile(t, "compose.m4.yaml")

	for _, required := range []string{
		"name: freebuddy-remote-relay-m4",
		"relay_internal",
		"relay_outbound",
		"driver: bridge",
	} {
		if !strings.Contains(override, required) {
			t.Fatalf("compose.m4.yaml missing %q", required)
		}
	}

	for _, forbidden := range []string{
		"ports:",
		"8080:8080",
		"edge:",
		"internal: true",
	} {
		if strings.Contains(override, forbidden) {
			t.Fatalf("compose.m4.yaml must not contain %q", forbidden)
		}
	}
}

func TestM4ExampleEnvContractAndFailClosed(t *testing.T) {
	example := readFile(t, "remote-relay.m4.env.example")

	for _, required := range []string{
		"RELAY_ENV_FILE=./remote-relay.m4.env.example",
		"RELAY_DOMAIN=relay.invalid",
		"PUBLIC_BASE_URL=https://relay.invalid",
		"DEV_AUTH_MODE=false",
		"WECHAT_APP_ID=REPLACE_ME",
		"WECHAT_APP_SECRET=REPLACE_ME",
		"ADMIN_OPENID=REPLACE_ME",
		"TOKEN_HASH_PEPPER=REPLACE_ME",
	} {
		if !strings.Contains(example, required) {
			t.Fatalf("remote-relay.m4.env.example missing %q", required)
		}
	}

	for _, forbidden := range []string{
		"DEV_AUTH_ADMIN_TOKEN",
		"DEV_AUTH_HOST_TOKEN",
		"DEV_ADMIN_TOKEN",
		"DEV_HOST_TOKEN",
	} {
		if strings.Contains(example, forbidden) {
			t.Fatalf("remote-relay.m4.env.example must not set %q when DEV_AUTH_MODE=false", forbidden)
		}
	}

	// Verify the example configuration fails closed in config.LoadFromEnv()
	// because TOKEN_HASH_PEPPER=REPLACE_ME is shorter than 16 chars.
	t.Setenv("LISTEN_ADDR", ":8080")
	t.Setenv("PUBLIC_BASE_URL", "https://relay.invalid")
	t.Setenv("SQLITE_PATH", "/data/relay.db")
	t.Setenv("TRUST_PROXY", "false")
	t.Setenv("LOG_LEVEL", "info")
	t.Setenv("LOG_FORMAT", "json")
	t.Setenv("SHUTDOWN_GRACE_PERIOD", "10s")
	t.Setenv("DEV_AUTH_MODE", "false")
	t.Setenv("WECHAT_APP_ID", "REPLACE_ME")
	t.Setenv("WECHAT_APP_SECRET", "REPLACE_ME")
	t.Setenv("ADMIN_OPENID", "REPLACE_ME")
	t.Setenv("TOKEN_HASH_PEPPER", "REPLACE_ME")
	t.Setenv("DEV_AUTH_ADMIN_TOKEN", "")
	t.Setenv("DEV_AUTH_HOST_TOKEN", "")

	if _, err := config.LoadFromEnv(); err == nil {
		t.Fatal("expected remote-relay.m4.env.example values to fail closed in config.LoadFromEnv()")
	} else if !strings.Contains(err.Error(), "TOKEN_HASH_PEPPER") {
		t.Fatalf("expected TOKEN_HASH_PEPPER fail-closed error, got: %v", err)
	}
}

func TestM4DockerComposeMergedConfig(t *testing.T) {
	dockerPath, err := exec.LookPath("docker")
	if err != nil {
		t.Skip("docker CLI not found on system, skipping docker compose config check")
	}

	// Ensure `docker compose` subcommand is available (does not require daemon).
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := exec.CommandContext(ctx, dockerPath, "compose", "version").Run(); err != nil {
		t.Skipf("docker compose plugin unavailable: %v", err)
	}

	baseArgs := []string{
		"compose",
		"--env-file", "remote-relay.m4.env.example",
		"-f", "compose.yaml",
		"-f", "compose.m4.yaml",
	}
	exampleEnv := []string{"PATH=" + os.Getenv("PATH"), "HOME=" + os.Getenv("HOME")}

	// 1. Verify `config --quiet` succeeds without printing secrets.
	quietCmd := exec.CommandContext(ctx, dockerPath, append(append([]string{}, baseArgs...), "config", "--quiet")...)
	quietCmd.Env = exampleEnv
	var quietOut, quietErr bytes.Buffer
	quietCmd.Stdout = &quietOut
	quietCmd.Stderr = &quietErr
	if err := quietCmd.Run(); err != nil {
		t.Fatalf("docker compose config --quiet failed: %v\nstderr: %s", err, quietErr.String())
	}
	if quietOut.Len() != 0 {
		t.Fatalf("docker compose config --quiet produced unexpected stdout: %s", quietOut.String())
	}

	// 2. Verify `config --services` returns relay and caddy.
	servicesCmd := exec.CommandContext(ctx, dockerPath, append(append([]string{}, baseArgs...), "config", "--services")...)
	servicesCmd.Env = exampleEnv
	var servicesOut, servicesErr bytes.Buffer
	servicesCmd.Stdout = &servicesOut
	servicesCmd.Stderr = &servicesErr
	if err := servicesCmd.Run(); err != nil {
		t.Fatalf("docker compose config --services failed: %v\nstderr: %s", err, servicesErr.String())
	}
	services := strings.Fields(servicesOut.String())
	slices.Sort(services)
	if !slices.Equal(services, []string{"caddy", "relay"}) {
		t.Fatalf("expected services [relay caddy], got %v", services)
	}

	missingFileCmd := exec.CommandContext(ctx, dockerPath, append(append([]string{}, baseArgs...), "config", "--quiet")...)
	missingFileCmd.Env = append(append([]string{}, exampleEnv...), "RELAY_ENV_FILE=")
	if output, err := missingFileCmd.CombinedOutput(); err == nil || !bytes.Contains(output, []byte("dedicated M4 environment file")) {
		t.Fatalf("M4 config must require a dedicated environment file: %v", err)
	}

	// 3. Verify merged structural properties using example placeholders only.
	renderCmd := exec.CommandContext(ctx, dockerPath, append(append([]string{}, baseArgs...), "config", "--format", "json")...)
	// Clear the example's directory variables to verify the override's defaults,
	// which must not reuse the M2 mounts even with a minimal operator env file.
	renderCmd.Env = append(append([]string{}, exampleEnv...), "RELAY_DATA_DIR=", "CADDY_DATA_DIR=", "CADDY_CONFIG_DIR=")
	var renderOut, renderErr bytes.Buffer
	renderCmd.Stdout = &renderOut
	renderCmd.Stderr = &renderErr
	if err := renderCmd.Run(); err != nil {
		t.Fatalf("docker compose config failed: %v\nstderr: %s", err, renderErr.String())
	}
	type service struct {
		Networks    map[string]json.RawMessage
		Environment map[string]string
		Expose      []string
		Ports       []struct {
			Published string
			Target    int
			Protocol  string
		}
		Volumes []struct{ Source, Target string }
	}
	var project struct {
		Name     string
		Services map[string]service
		Networks map[string]struct {
			Name     string
			Driver   string
			Internal bool
		}
	}
	if err := json.Unmarshal(renderOut.Bytes(), &project); err != nil {
		t.Fatalf("parse merged Compose config: %v", err)
	}
	if project.Name != "freebuddy-remote-relay-m4" {
		t.Fatalf("unexpected M4 project name %q", project.Name)
	}
	relay := project.Services["relay"]
	caddy := project.Services["caddy"]
	assertNetworks := func(name string, svc service, expected ...string) {
		t.Helper()
		var actual []string
		for network := range svc.Networks {
			actual = append(actual, network)
		}
		slices.Sort(actual)
		if !slices.Equal(actual, expected) {
			t.Fatalf("%s networks: got %v, want %v", name, actual, expected)
		}
	}
	assertNetworks("relay", relay, "relay_internal", "relay_outbound")
	assertNetworks("caddy", caddy, "edge", "relay_internal")
	if !project.Networks["relay_internal"].Internal || project.Networks["relay_outbound"].Internal || project.Networks["relay_outbound"].Driver != "bridge" {
		t.Fatal("M4 must retain the internal proxy network and provide a separate egress bridge")
	}
	if len(relay.Ports) != 0 || !slices.Equal(relay.Expose, []string{"8080"}) {
		t.Fatal("M4 Relay port 8080 must stay inside Docker")
	}
	var published []string
	for _, port := range caddy.Ports {
		if port.Published != strconv.Itoa(port.Target) {
			t.Fatal("unexpected Caddy port mapping")
		}
		published = append(published, port.Published+"/"+port.Protocol)
	}
	slices.Sort(published)
	if !slices.Equal(published, []string{"443/tcp", "443/udp", "80/tcp"}) {
		t.Fatalf("unexpected published Caddy ports: %v", published)
	}
	if relay.Environment["DEV_AUTH_MODE"] != "false" {
		t.Fatal("M4 must run in WeChat authentication mode")
	}
	for _, key := range []string{"WECHAT_APP_ID", "WECHAT_APP_SECRET", "ADMIN_OPENID", "TOKEN_HASH_PEPPER"} {
		if relay.Environment[key] != "REPLACE_ME" {
			t.Fatalf("sample relay environment missing %s", key)
		}
		if _, ok := caddy.Environment[key]; ok {
			t.Fatalf("Caddy must not receive %s", key)
		}
	}
	for _, key := range []string{"DEV_AUTH_ADMIN_TOKEN", "DEV_AUTH_HOST_TOKEN"} {
		if _, ok := relay.Environment[key]; ok {
			t.Fatalf("M4 Relay must not inherit %s from the M2 env file", key)
		}
	}
	assertMount := func(svc service, target, source string) {
		t.Helper()
		for _, vol := range svc.Volumes {
			if vol.Target == target && vol.Source == source {
				return
			}
		}
		t.Fatalf("missing M4 bind mount %s -> %s", source, target)
	}
	assertMount(relay, "/data", "/var/lib/freebuddy/remote-relay-m4")
	assertMount(caddy, "/data", "/var/lib/freebuddy/caddy-data-m4")
	assertMount(caddy, "/config", "/var/lib/freebuddy/caddy-config-m4")
}

func TestValidateM4ArtifactsScript(t *testing.T) {
	scriptPath, err := filepath.Abs("validate-m4-artifacts.sh")
	if err != nil {
		t.Fatal(err)
	}

	t.Run("real_compose_check_succeeds_without_printing_secrets", func(t *testing.T) {
		if _, err := exec.LookPath("docker"); err != nil {
			t.Skip("docker CLI not found")
		}
		if err := exec.Command("docker", "compose", "version").Run(); err != nil {
			t.Skip("docker compose plugin unavailable")
		}

		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, "/bin/sh", scriptPath)
		cmd.Env = append(os.Environ(), "RELAY_ENV_FILE=/nonexistent/pretend-production.env")
		var stdout, stderr bytes.Buffer
		cmd.Stdout = &stdout
		cmd.Stderr = &stderr
		if err := cmd.Run(); err != nil {
			t.Fatalf("validate-m4-artifacts.sh failed: %v\nstdout: %s\nstderr: %s", err, stdout.String(), stderr.String())
		}
		if !strings.Contains(stdout.String(), "M4 deployment artifacts validated") {
			t.Fatalf("unexpected stdout: %s", stdout.String())
		}
		for _, forbiddenInOut := range []string{"WECHAT_APP_SECRET", "TOKEN_HASH_PEPPER", "REPLACE_ME"} {
			if strings.Contains(stdout.String(), forbiddenInOut) || strings.Contains(stderr.String(), forbiddenInOut) {
				t.Fatalf("validate-m4-artifacts.sh must not print config/secret marker %q", forbiddenInOut)
			}
		}
	})

	t.Run("mock_docker_rejects_boundary_violations", func(t *testing.T) {
		runWithRendered := func(renderedYAML string) (int, string, string) {
			t.Helper()
			tmp := t.TempDir()
			binDir := filepath.Join(tmp, "bin")
			if err := os.MkdirAll(binDir, 0755); err != nil {
				t.Fatal(err)
			}
			renderedFile := filepath.Join(binDir, "rendered.yaml")
			if err := os.WriteFile(renderedFile, []byte(renderedYAML), 0600); err != nil {
				t.Fatal(err)
			}
			mockDocker := `#!/bin/sh
test "$1" = compose && test "$2" = --env-file || exit 1
case "$3" in */remote-relay.m4.env.example) ;; *) exit 1 ;; esac
for arg in "$@"; do
	if [ "$arg" = "--quiet" ]; then
		exit 0
	fi
done
cat "$(dirname "$0")/rendered.yaml"
`
			if err := os.WriteFile(filepath.Join(binDir, "docker"), []byte(mockDocker), 0755); err != nil {
				t.Fatal(err)
			}

			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			cmd := exec.CommandContext(ctx, "/bin/sh", scriptPath)
			cmd.Env = []string{
				"PATH=" + binDir + string(filepath.ListSeparator) + os.Getenv("PATH"),
			}
			var stdout, stderr bytes.Buffer
			cmd.Stdout = &stdout
			cmd.Stderr = &stderr
			err := cmd.Run()
			code := 0
			if err != nil {
				if exitErr, ok := err.(*exec.ExitError); ok {
					code = exitErr.ExitCode()
				} else {
					t.Fatal(err)
				}
			}
			return code, stdout.String(), stderr.String()
		}

		validRendered := `name: freebuddy-remote-relay-m4
services:
  caddy:
    networks:
      edge: null
      relay_internal: null
    ports:
      - published: "80"
      - published: "443"
  relay:
    networks:
      relay_internal: null
      relay_outbound: null
networks:
  edge:
    driver: bridge
  relay_internal:
    internal: true
  relay_outbound:
    driver: bridge
`
		if code, _, errStr := runWithRendered(validRendered); code != 0 {
			t.Fatalf("expected valid rendered config to pass, got %d: %s", code, errStr)
		}

		badPort := strings.Replace(validRendered, "published: \"443\"", "published: \"8080\"", 1)
		if code, _, _ := runWithRendered(badPort); code == 0 {
			t.Fatal("expected published 8080 to fail validation")
		}

		caddyOnOutbound := strings.Replace(validRendered, "      relay_internal: null\n    ports:", "      relay_internal: null\n      relay_outbound: null\n    ports:", 1)
		if code, _, _ := runWithRendered(caddyOnOutbound); code == 0 {
			t.Fatal("expected caddy joining relay_outbound to fail validation")
		}

		nonInternal := strings.Replace(validRendered, "    internal: true", "    driver: bridge", 1)
		if code, _, _ := runWithRendered(nonInternal); code == 0 {
			t.Fatal("expected non-internal relay_internal to fail validation")
		}
	})
}

func TestM4RunbookCoverageAndBashSyntax(t *testing.T) {
	runbook := readFile(t, filepath.Join("..", "DEPLOYMENT-M4.md"))

	for _, required := range []string{
		"DEV_AUTH_MODE=false",
		"WECHAT_APP_ID",
		"WECHAT_APP_SECRET",
		"ADMIN_OPENID",
		"TOKEN_HASH_PEPPER",
		"request",
		"socket",
		"api.weixin.qq.com",
		"relay_internal",
		"relay_outbound",
		"freebuddy-remote-relay-m4",
		"config --quiet",
		"config --services",
		"validate-m4-artifacts.sh",
		"80/443",
		"8080",
	} {
		if !strings.Contains(runbook, required) {
			t.Fatalf("DEPLOYMENT-M4.md missing %q", required)
		}
	}

	if strings.Contains(runbook, "compose.m4.yaml config\n") {
		t.Fatal("DEPLOYMENT-M4.md must not instruct bare 'compose config'")
	}

	bashPath, err := exec.LookPath("bash")
	if err != nil {
		t.Skip("bash not found on system, skipping M4 runbook bash syntax check")
	}

	lines := strings.Split(runbook, "\n")
	inBlock := false
	blockLang := ""
	var currentBlock []string
	startLine := 0
	checkedCount := 0

	for idx, line := range lines {
		if strings.HasPrefix(line, "```") {
			if inBlock {
				inBlock = false
				if blockLang == "bash" {
					snippet := strings.Join(currentBlock, "\n")
					ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
					cmd := exec.CommandContext(ctx, bashPath, "-n")
					cmd.Stdin = strings.NewReader(snippet)
					var stderr bytes.Buffer
					cmd.Stderr = &stderr
					if err := cmd.Run(); err != nil {
						cancel()
						t.Fatalf("bash syntax check failed for M4 snippet at line %d:\n%s\nStderr: %s\nError: %v",
							startLine, snippet, stderr.String(), err)
					}
					cancel()
					checkedCount++
				}
				currentBlock = nil
			} else {
				inBlock = true
				blockLang = strings.TrimSpace(strings.TrimPrefix(line, "```"))
				startLine = idx + 1
				currentBlock = nil
			}
		} else if inBlock {
			currentBlock = append(currentBlock, line)
		}
	}

	if checkedCount == 0 {
		t.Fatal("expected at least one bash snippet in DEPLOYMENT-M4.md")
	}
}
