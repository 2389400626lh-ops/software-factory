// The scratch image contains only the gateway subcommand of factory-net.
package main

import (
	"fmt"
	"os"

	"github.com/agentrail-co/software-factory/go/factory-net/internal/gateway"
)

func main() {
	if len(os.Args) < 2 || os.Args[1] != "gateway" {
		os.Exit(2)
	}
	if err := gateway.Run(os.Args[2:], os.Stdin, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
