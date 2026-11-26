package node

import (
	"testing"
)

func TestOAuthEnrollmentOptions(t *testing.T) {
	const secret = "tskey-client-test-token-factory"
	tests := []struct {
		opts Options
		want string
	}{
		{Options{ClientSecret: secret, Tags: []string{"tag:worker"}}, secret + "?ephemeral=false"},
		{Options{ClientSecret: secret, Tags: []string{"tag:worker"}, Ephemeral: true}, secret + "?ephemeral=true"},
		{Options{ClientSecret: secret}, ""},
		{Options{ClientSecret: secret, Tags: []string{"tag:"}}, ""},
		{Options{ClientSecret: secret, Tags: []string{"tag:worker"}, ControlURL: "https://control.example.invalid"}, ""},
		{Options{ClientSecret: secret, Tags: []string{"tag:worker"}, AuthKey: "test-token-auth"}, ""},
		{Options{ClientSecret: secret + "?baseURL=ignored", Tags: []string{"tag:worker"}}, ""},
	}
	for i, tc := range tests {
		got, err := oauthSecret(tc.opts)
		if got != tc.want || (err != nil) != (tc.want == "") {
			t.Errorf("case %d: incorrect enrollment validation", i)
		}
	}
}
