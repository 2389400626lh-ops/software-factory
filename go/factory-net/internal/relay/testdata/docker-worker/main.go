// Synthetic loopback topology following ADR-0014. Use the production relay and
// data-plane handlers with an in-memory grant in place of a Tailscale peer.
package main

import (
	"context"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"

	"github.com/agentrail-co/software-factory/go/factory-net/internal/relay"
)

func target(origin string) relay.Upstream {
	u, err := url.Parse(origin)
	if err != nil {
		log.Fatal(err)
	}
	return relay.Upstream{Origin: u}
}

func loopback() net.Listener {
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		log.Fatal(err)
	}
	return ln
}

func main() {
	if len(os.Args) != 3 {
		log.Fatal("expected a model and Git fixture origin")
	}
	coordinator, worker := loopback(), loopback()
	defer coordinator.Close()
	defer worker.Close()
	plane := relay.DataPlane(target(os.Args[1]), target(os.Args[2]), relay.Upstream{}, func(r *http.Request) context.Context {
		switch {
		case strings.HasPrefix(r.URL.Path, "/git/test-session/"):
			return context.Background()
		case strings.HasPrefix(r.URL.Path, "/model/") && r.Header.Get("Authorization") == "Bearer test-token-model":
			return context.Background()
		default:
			return nil
		}
	})
	go http.Serve(coordinator, plane)
	fmt.Println("http://" + worker.Addr().String())
	log.Fatal(http.Serve(worker, relay.Worker(target("http://"+coordinator.Addr().String()))))
}
