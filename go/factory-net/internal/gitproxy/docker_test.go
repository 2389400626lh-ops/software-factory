package gitproxy

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

// Opt-in with an existing local image containing git and sh. Run this on
// either Docker Desktop/macOS or native Linux with the default docker0 bridge.
func TestDockerReach(t *testing.T) {
	image := os.Getenv("FACTORY_NET_TEST_DOCKER_IMAGE")
	if image == "" {
		t.Skip("set FACTORY_NET_TEST_DOCKER_IMAGE to a local image with git to test container reachability")
	}
	var adv bytes.Buffer
	writePacket(&adv, "# service=git-upload-pack\n")
	adv.WriteString("0000")
	writePacket(&adv, strings.Repeat("1", 40)+" refs/heads/main\x00agent=test-git\n")
	adv.WriteString("0000")
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, password, ok := r.BasicAuth()
		if !ok || password != token {
			t.Error("missing upstream credential")
		}
		w.Header().Set("Content-Type", "application/x-git-upload-pack-advertisement")
		w.Write(adv.Bytes())
	}))
	defer up.Close()
	p := proxy(t, 0)
	req := request(up.URL)
	req.Reach = "docker"
	s := open(t, p, req)
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	const name = "sf-p1-20-git-reach"
	cmd := exec.CommandContext(ctx, "docker", "run", "--rm", "--pull=never", "-i", "--name", name, "--entrypoint", "sh", image, "-c",
		`read -r remote && git -c protocol.version=0 ls-remote "$remote" refs/heads/main`)
	cmd.Stdin = strings.NewReader(s.RemoteURL + "\n")
	out, err := cmd.Output()
	if err != nil || !strings.Contains(string(out), "refs/heads/main") {
		t.Fatal("container git ls-remote failed")
	}
}
