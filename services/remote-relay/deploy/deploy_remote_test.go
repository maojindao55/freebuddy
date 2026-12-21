package deploy

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// deployRemoteScript is executed as root on the shared production host, so its
// contract is pinned here: it must only ever recreate the relay service, must
// never print or source the env file, and must refuse to run without a strict
// manifest. The execution tests exercise the read-only dry-run path against a
// mocked `docker` binary.
const deployRemoteScript = "deploy-remote.sh"

func TestDeployRemoteScriptContract(t *testing.T) {
	path := filepath.Join(deployRemoteScript)
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" && info.Mode()&0111 == 0 {
		t.Fatal("deploy-remote.sh must be executable")
	}
	script := readFile(t, deployRemoteScript)

	bashPath, err := exec.LookPath("bash")
	if err != nil {
		t.Skip("bash not found on system, skipping deploy-remote.sh syntax validation")
	}
	if out, err := exec.Command(bashPath, "-n", path).CombinedOutput(); err != nil {
		t.Fatalf("bash -n failed for deploy-remote.sh: %v\n%s", err, out)
	}

	for _, required := range []string{
		"set -euo pipefail",
		"umask 077",
		"up -d --no-deps --no-build relay", // only the relay service, never dependencies, never a rebuild
		"src.backup(dst)",                  // online SQLite backup (WAL-consistent), not a file copy
		"pragma integrity_check",
		"schema_migrations", // rollback is blocked once new migrations ran
		"RELAY_EXPECTED_MIGRATIONS",
		"org.opencontainers.image.revision",
		"/readyz",
		"RELAY_DRY_RUN",
		"trusted.sha256",
		"hashlib.sha256",
		"flock -n 9",
		"trap 'exit 130' INT",
		"trap 'exit 143' TERM",
		"RELAY_IMAGE=", // the only env-file line the script rewrites
	} {
		if !strings.Contains(script, required) {
			t.Fatalf("deploy-remote.sh missing %q", required)
		}
	}

	for _, forbidden := range []string{
		"system prune", // shared host: unrelated containers and images must survive
		"image prune",
		"volume rm",
		"compose down",
		" compose config", // prints env secrets
		"set -x",
		"cat \"$RELAY_ENV_FILE\"",
		"source \"$RELAY_ENV_FILE\"",
		". \"$RELAY_ENV_FILE\"",
	} {
		if strings.Contains(script, forbidden) {
			t.Fatalf("deploy-remote.sh must not contain %q", forbidden)
		}
	}
	// The script must never write the Caddyfile: it may only check that it exists.
	for _, line := range strings.Split(script, "\n") {
		trimmed := strings.TrimSpace(line)
		if strings.Contains(trimmed, "Caddyfile") && !strings.HasPrefix(trimmed, "#") &&
			!strings.Contains(trimmed, "-f \"") && !strings.Contains(trimmed, "for asset in") {
			t.Fatalf("deploy-remote.sh references Caddyfile outside an existence check: %q", line)
		}
	}
}

const deployRemoteFixtureSHA = "9e6cc669151b43405b497634967736021998f667"

type deployRemoteFixture struct {
	root     string
	envFile  string
	bundle   string
	dockerIO string // mocked docker stderr/stdout capture
}

func (f *deployRemoteFixture) writeBundle(t *testing.T, manifest string) {
	t.Helper()
	dir := filepath.Join(f.root, "bundle-src")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(dir, "manifest"), manifest)
	writeFile(t, filepath.Join(dir, "image.tar.gz"), "not-a-real-image")
	var trusted strings.Builder
	for _, item := range []struct{ rel, name string }{
		{"freebuddy-relay-deploy.sh", "freebuddy-relay-deploy.sh"},
		{filepath.Join("deploy", "compose.yaml"), "deploy/compose.yaml"},
		{filepath.Join("deploy", "compose.m4.yaml"), "deploy/compose.m4.yaml"},
	} {
		fmt.Fprintf(&trusted, "%s  %s\n", fileSHA256(t, filepath.Join(f.root, "opt", item.rel)), item.name)
	}
	writeFile(t, filepath.Join(dir, "trusted.sha256"), trusted.String())
	run(t, f.root, "tar", "-cf", f.bundle, "-C", dir, "manifest", "image.tar.gz", "trusted.sha256")
}

func newDeployRemoteFixture(t *testing.T) *deployRemoteFixture {
	t.Helper()
	for _, cmd := range []string{"bash", "python3", "tar"} {
		if _, err := exec.LookPath(cmd); err != nil {
			t.Skipf("%s not found, skipping deploy-remote.sh execution tests", cmd)
		}
	}
	f := &deployRemoteFixture{root: t.TempDir()}
	for _, dir := range []string{"bin", "etc", "opt/deploy", "data", "home/relay-deploy", "var/backups"} {
		if err := os.MkdirAll(filepath.Join(f.root, dir), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	// Trusted assets mirror the host layout /opt/freebuddy-m4/{deploy/*,freebuddy-relay-deploy.sh}.
	script, err := os.ReadFile(deployRemoteScript)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(f.root, "opt", "freebuddy-relay-deploy.sh"), script, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, asset := range []string{"compose.yaml", "compose.m4.yaml", "Caddyfile"} {
		writeFile(t, filepath.Join(f.root, "opt", "deploy", asset), readFile(t, asset))
	}
	f.envFile = filepath.Join(f.root, "etc", "relay-m4.env")
	owner, _ := os.LookupEnv("USER")
	if owner == "" {
		owner = "root"
	}
	writeFile(t, f.envFile, "RELAY_IMAGE=freebuddy/remote-relay:m4-aaaaaaaa\n"+
		"RELAY_DOMAIN=relay.example\n"+
		"RELAY_DATA_DIR="+filepath.Join(f.root, "data")+"\n"+
		"WECHAT_APP_SECRET=NEVER_PRINT_THIS_SECRET\n")
	if err := os.Chmod(f.envFile, 0o600); err != nil {
		t.Fatal(err)
	}
	// A live SQLite database with the seven shipped migrations applied.
	db := filepath.Join(f.root, "data", "relay.db")
	run(t, f.root, "python3", "-c", `import sqlite3, sys
c = sqlite3.connect(sys.argv[1])
c.execute("create table schema_migrations(version integer primary key, name text, applied_at text)")
c.executemany("insert into schema_migrations values(?,?,?)", [(i, "00%d_x.sql" % i, "now") for i in range(1, 8)])
c.commit()`, db)
	f.dockerIO = filepath.Join(f.root, "docker.log")
	// The mock only answers the read-only queries the dry run performs.
	mock := `#!/usr/bin/env bash
echo "docker $*" >> "` + f.dockerIO + `"
case "$*" in
  "compose version --short") echo "v2.40.3+ds1-0ubuntu1" ;;
  ps*) echo "c0ffee" ;;
  "inspect --format {{index .Config.Labels \"com.docker.compose.project\"}} c0ffee") echo "freebuddy-remote-relay-m4" ;;
  "inspect --format {{.Config.Image}} c0ffee") echo "freebuddy/remote-relay:m4-aaaaaaaa" ;;
  "inspect --format {{.State.Health.Status}} c0ffee") echo "healthy" ;;
  *) echo "unexpected docker call: $*" >&2; exit 1 ;;
esac
`
	writeFile(t, filepath.Join(f.root, "bin", "docker"), mock)
	if err := os.Chmod(filepath.Join(f.root, "bin", "docker"), 0o755); err != nil {
		t.Fatal(err)
	}
	f.bundle = filepath.Join(f.root, "home", "relay-deploy", "bundle.tar")
	return f
}

func (f *deployRemoteFixture) run(t *testing.T, env map[string]string) (string, error) {
	t.Helper()
	cmd := exec.Command("bash", deployRemoteScript)
	cmd.Env = []string{
		"PATH=" + filepath.Join(f.root, "bin") + ":" + os.Getenv("PATH"),
		"HOME=" + f.root,
		"RELAY_DEPLOY_ROOT=" + filepath.Join(f.root, "opt"),
		"RELAY_BUNDLE=" + f.bundle,
		"RELAY_ENV_FILE=" + f.envFile,
		"RELAY_ENV_FILE_OWNER=" + env["owner"],
		"RELAY_BACKUP_DIR=" + filepath.Join(f.root, "var", "backups"),
		"RELAY_LOCK_FILE=" + filepath.Join(f.root, "deploy.lock"),
		"DEPLOY_DRY_RUN=" + env["DEPLOY_DRY_RUN"],
	}
	out, err := cmd.CombinedOutput()
	return string(out), err
}

func writeFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func run(t *testing.T, dir string, name string, args ...string) {
	t.Helper()
	cmd := exec.Command(name, args...)
	cmd.Dir = dir
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("%s %v failed: %v\n%s", name, args, err, out)
	}
}

func TestDeployRemoteScriptDryRunChangesNothing(t *testing.T) {
	f := newDeployRemoteFixture(t)
	f.writeBundle(t, "RELAY_SHA="+deployRemoteFixtureSHA+"\n"+
		"RELAY_IMAGE=freebuddy/remote-relay:m4-9e6cc669\n"+
		"RELAY_SOURCE=https://example.invalid/commit/"+deployRemoteFixtureSHA+"\n")
	before, _ := os.ReadFile(f.envFile)
	owner, _ := os.LookupEnv("USER")

	out, err := f.run(t, map[string]string{"DEPLOY_DRY_RUN": "1", "owner": owner})
	if err != nil {
		t.Fatalf("dry run must succeed, got %v\n%s", err, out)
	}
	for _, required := range []string{"trusted assets match this commit", "[dry-run] no changes were made", "docker compose 2.40.3", "m4-9e6cc669", "relay.example", "7:1,2,3,4,5,6,7"} {
		if !strings.Contains(out, required) {
			t.Fatalf("dry run output missing %q:\n%s", required, out)
		}
	}
	if strings.Contains(out, "NEVER_PRINT_THIS_SECRET") {
		t.Fatal("dry run printed an env file secret")
	}
	after, _ := os.ReadFile(f.envFile)
	if string(before) != string(after) {
		t.Fatal("dry run modified the env file")
	}
	if info, err := os.Stat(f.envFile); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("dry run changed env file mode: %v %v", info, err)
	}
	entries, _ := os.ReadDir(filepath.Join(f.root, "var", "backups"))
	if len(entries) != 0 {
		t.Fatalf("dry run must not create backups, found %d files", len(entries))
	}
	if _, err := os.Stat(filepath.Join(f.root, "opt", "releases")); !os.IsNotExist(err) {
		t.Fatalf("dry run must not create a release directory: %v", err)
	}
	dockerLog, _ := os.ReadFile(f.dockerIO)
	for _, forbidden := range []string{"up ", "rmi", "load", "exec", "rm "} {
		if strings.Contains(string(dockerLog), forbidden) {
			t.Fatalf("dry run issued a mutating docker command (%q):\n%s", forbidden, dockerLog)
		}
	}
}

func TestDeployRemoteScriptRefusesInvalidInput(t *testing.T) {
	owner, _ := os.LookupEnv("USER")
	cases := []struct {
		name     string
		manifest string
		dryRun   string
		want     string
	}{
		{"sha not a commit", "RELAY_SHA=nope\nRELAY_IMAGE=freebuddy/remote-relay:m4-9e6cc669\n", "1", "RELAY_SHA"},
		{"tag not derived from sha", "RELAY_SHA=" + deployRemoteFixtureSHA + "\nRELAY_IMAGE=freebuddy/remote-relay:m4-deadbeef\n", "1", "prefix of RELAY_SHA"},
		{"foreign repository", "RELAY_SHA=" + deployRemoteFixtureSHA + "\nRELAY_IMAGE=evil/relay:m4-9e6cc669\n", "1", "image repository must be"},
		{"non m4 tag", "RELAY_SHA=" + deployRemoteFixtureSHA + "\nRELAY_IMAGE=freebuddy/remote-relay:latest\n", "1", "image tag must look like"},
		{"unprivileged real run", "RELAY_SHA=" + deployRemoteFixtureSHA + "\nRELAY_IMAGE=freebuddy/remote-relay:m4-9e6cc669\n", "0", "must run as root"},
		{"env file world readable", "RELAY_SHA=" + deployRemoteFixtureSHA + "\nRELAY_IMAGE=freebuddy/remote-relay:m4-9e6cc669\n", "1", "mode 0600"},
		{"invalid expected migrations", "RELAY_SHA=" + deployRemoteFixtureSHA + "\nRELAY_IMAGE=freebuddy/remote-relay:m4-9e6cc669\nRELAY_EXPECTED_MIGRATIONS=bogus\n", "1", "RELAY_EXPECTED_MIGRATIONS"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newDeployRemoteFixture(t)
			f.writeBundle(t, tc.manifest)
			if tc.want == "mode 0600" {
				if err := os.Chmod(f.envFile, 0o644); err != nil {
					t.Fatal(err)
				}
			}
			out, err := f.run(t, map[string]string{"DEPLOY_DRY_RUN": tc.dryRun, "owner": owner})
			if err == nil {
				t.Fatalf("expected refusal, got success:\n%s", out)
			}
			exitErr, ok := err.(*exec.ExitError)
			if !ok || exitErr.ExitCode() != 2 {
				t.Fatalf("refusals must exit 2 (nothing changed), got %v", err)
			}
			if !strings.Contains(out, tc.want) {
				t.Fatalf("output missing %q:\n%s", tc.want, out)
			}
			if strings.Contains(out, "[dry-run]") {
				t.Fatal("refused run must not print a plan")
			}
		})
	}
}

func TestDeployRemoteScriptRefusesDriftedTrustedAsset(t *testing.T) {
	f := newDeployRemoteFixture(t)
	f.writeBundle(t, "RELAY_SHA="+deployRemoteFixtureSHA+"\n"+
		"RELAY_IMAGE=freebuddy/remote-relay:m4-9e6cc669\n")
	scriptPath := filepath.Join(f.root, "opt", "freebuddy-relay-deploy.sh")
	if err := os.WriteFile(scriptPath, []byte("tampered\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	owner, _ := os.LookupEnv("USER")
	out, err := f.run(t, map[string]string{"DEPLOY_DRY_RUN": "1", "owner": owner})
	if err == nil {
		t.Fatalf("drifted trusted asset must be refused, got success:\n%s", out)
	}
	exitErr, ok := err.(*exec.ExitError)
	if !ok || exitErr.ExitCode() != 2 {
		t.Fatalf("drift must exit 2 before any change, got %v\n%s", err, out)
	}
	if !strings.Contains(out, "differ from this commit") {
		t.Fatalf("output missing drift message:\n%s", out)
	}
	if _, statErr := os.Stat(filepath.Join(f.root, "opt", "releases")); !os.IsNotExist(statErr) {
		t.Fatal("refused run created a release directory")
	}
}

func TestDeployRemoteScriptDryRunAcceptsExpectedMigrations(t *testing.T) {
	f := newDeployRemoteFixture(t)
	f.writeBundle(t, "RELAY_SHA="+deployRemoteFixtureSHA+"\n"+
		"RELAY_IMAGE=freebuddy/remote-relay:m4-9e6cc669\n"+
		"RELAY_EXPECTED_MIGRATIONS=8:1,2,3,4,5,6,7,8\n")
	owner, _ := os.LookupEnv("USER")

	out, err := f.run(t, map[string]string{"DEPLOY_DRY_RUN": "1", "owner": owner})
	if err != nil {
		t.Fatalf("dry run with valid RELAY_EXPECTED_MIGRATIONS must succeed, got %v\n%s", err, out)
	}
	if !strings.Contains(out, "expected schema migrations: 8:1,2,3,4,5,6,7,8") {
		t.Fatalf("dry run output missing expected schema migrations line:\n%s", out)
	}
}

func fileSHA256(t *testing.T, path string) string {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}
