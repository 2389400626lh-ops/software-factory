package budget

import (
	"strings"
	"testing"

	"cel.dev/cel-go/cel"
)

// actual evaluates expr with the variables declared either statically or as dyn map members,
// and returns the runtime cost cel-go tracked.
func actual(t *testing.T, decls []cel.EnvOption, expr string, vars map[string]any, estimator bool) uint64 {
	t.Helper()
	env, err := cel.NewEnv(decls...)
	if err != nil {
		t.Fatal(err)
	}
	checked, issues := env.Compile(expr)
	if issues.Err() != nil {
		t.Fatal(issues.Err())
	}
	opts := []cel.ProgramOption{cel.EvalOptions(cel.OptTrackCost)}
	if estimator {
		opts = append(opts, cel.CostTracking(Estimator{}))
	}
	program, err := env.Program(checked, opts...)
	if err != nil {
		t.Fatal(err)
	}
	_, details, err := program.Eval(vars)
	if err != nil {
		t.Fatalf("%s: %v", expr, err)
	}
	return *details.ActualCost()
}

func TestDynamicCallsCostWhatTypedCallsCost(t *testing.T) {
	s := strings.Repeat("x", 2000)
	b := []byte(s)
	typed := []cel.EnvOption{
		cel.Variable("s", cel.StringType), cel.Variable("t", cel.StringType),
		cel.Variable("b", cel.BytesType), cel.Variable("l", cel.ListType(cel.StringType)),
		cel.Variable("n", cel.IntType),
	}
	dynamic := []cel.EnvOption{cel.Variable("p", cel.MapType(cel.StringType, cel.DynType))}
	typedVars := map[string]any{"s": s, "t": "xx", "b": b, "l": []string{"a", "b", "c"}, "n": 4}
	dynVars := map[string]any{"p": map[string]any{"s": s, "t": "xx", "b": b, "l": []string{"a", "b", "c"}, "n": 4}}
	cases := []struct{ typed, dynamic string }{
		{"size(s + s + s)", "size(p.s + p.s + p.s)"},
		{"size(b + b)", "size(p.b + p.b)"},
		{"s < t", "p.s < p.t"},
		{"s >= s", "p.s >= p.s"},
		{"'zz' in l", "'zz' in p.l"},
		{"size(string(b))", "size(string(p.b))"},
		{"size(bytes(s))", "size(bytes(p.s))"},
		{"n + n > 3", "p.n + p.n > 3"},
		{"size(l + l)", "size(p.l + p.l)"},
	}
	for _, c := range cases {
		want := actual(t, typed, c.typed, typedVars, true)
		withoutEstimator := actual(t, typed, c.typed, typedVars, false)
		if want != withoutEstimator {
			t.Errorf("%s: the estimator changed a typed call's cost: %d, was %d", c.typed, want, withoutEstimator)
		}
		got := actual(t, dynamic, c.dynamic, dynVars, true)
		// The dynamic form reads p.<field> (one select, cost 1, each) where the typed form reads a
		// variable; the call charges must match, so the totals differ by exactly the selects.
		selects := uint64(strings.Count(c.dynamic, "p."))
		if got != want+selects {
			t.Errorf("%s costs %d, %s costs %d", c.dynamic, got, c.typed, want)
		}
	}
}

func TestConcatenationOfDynamicStringsIsCharged(t *testing.T) {
	s := strings.Repeat("x", 200_000)
	dynamic := []cel.EnvOption{cel.Variable("p", cel.MapType(cel.StringType, cel.DynType))}
	vars := map[string]any{"p": map[string]any{"s": s}}
	before := actual(t, dynamic, "size(p.s + p.s + p.s + p.s)", vars, false)
	after := actual(t, dynamic, "size(p.s + p.s + p.s + p.s)", vars, true)
	if before > 100 {
		t.Fatalf("expected cel-go alone to undercharge, got %d", before)
	}
	// (400k + 600k + 800k) / 10 for the three concatenations.
	if after < 180_000 {
		t.Fatalf("expected the concatenations to be charged by size, got %d", after)
	}
}
