package main

import (
	"bufio"
	"errors"
	"io"
	"os"
	"strings"
)

func envAny(keys ...string) bool {
	for _, key := range keys {
		if os.Getenv(key) != "" {
			return true
		}
	}
	return false
}

func readClientSecret(stdin bool, r io.Reader) (string, error) {
	if stdin {
		const limit = 4096
		line, err := bufio.NewReader(io.LimitReader(r, limit+1)).ReadString('\n')
		if err != nil && !errors.Is(err, io.EOF) {
			return "", errors.New("could not read OAuth client secret from stdin")
		}
		secret := strings.TrimSpace(line)
		if len(line) > limit || secret == "" {
			return "", errors.New("expected an OAuth client secret on the first line of stdin")
		}
		return secret, nil
	}
	if secret := os.Getenv("FACTORY_NET_OAUTH_CLIENT_SECRET"); secret != "" {
		return strings.TrimSpace(secret), nil
	}
	return strings.TrimSpace(os.Getenv("TS_CLIENT_SECRET")), nil
}
