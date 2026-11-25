package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	_ "time/tzdata"

	"agentrail.dev/cel-wasm/bridge"
	"agentrail.dev/cel-wasm/budget"
	"cel.dev/cel-go/cel"
	"cel.dev/cel-go/common/ast"
	"cel.dev/cel-go/common/types"
	"cel.dev/cel-go/interpreter"
	"google.golang.org/protobuf/encoding/protojson"
)

const programSlots = 128
const maxCost = 10_000
const maxOutputBytes = 256 * 1024

type request struct {
	Op         string
	Expression string
	Expect     string
	Variables  map[string]any
	Bindings   map[string]any
	Handle     uint32
}

type issue struct {
	Message string `json:"message"`
	Line    int    `json:"line"`
	Column  int    `json:"column"`
}

type failure struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

type reply struct {
	Handle     uint32          `json:"handle,omitempty"`
	OutputType string          `json:"outputType,omitempty"`
	Errors     []issue         `json:"errors,omitempty"`
	Error      *failure        `json:"error,omitempty"`
	Value      json.RawMessage `json:"value,omitempty"`
}

type entry struct {
	id      uint32
	program cel.Program
	decls   map[string]*declaration
	expect  string
}

var programs [programSlots]entry
var nextID uint32

//go:wasmexport reserve
func reserve(size uint32) uint32 { return bridge.Reserve(size) }

//go:wasmexport call
func call() uint32 { return bridge.Call(handle) }

//go:wasmexport response
func response() uint32 { return bridge.Response() }

func main() {}

func handle(input []byte) any {
	var req request
	decoder := json.NewDecoder(bytes.NewReader(input))
	decoder.UseNumber()
	if err := decoder.Decode(&req); err != nil {
		return failed("invalid_request", err)
	}
	switch req.Op {
	case "compile", "check":
		return compile(req)
	case "eval":
		return evaluate(req)
	default:
		return failed("invalid_request", fmt.Errorf("unknown operation %q", req.Op))
	}
}

func compile(req request) reply {
	registry, err := types.NewRegistry()
	if err != nil {
		return compilerError(err)
	}
	p := &provider{Provider: registry, records: make(map[string]*declaration)}
	opts := []cel.EnvOption{
		cel.CustomTypeProvider(p),
		cel.ParserExpressionSizeLimit(4096),
		cel.ParserRecursionLimit(64),
		cel.ExpressionNodeLimit(1024),
		cel.ExpressionNestingDepthLimit(64),
		cel.RegexProgramSizeLimit(10_000),
		cel.CrossTypeNumericComparisons(true),
		cel.DefaultUTCTimeZone(true),
	}
	decls := make(map[string]*declaration, len(req.Variables))
	for _, name := range sortedKeys(req.Variables) {
		decl, err := p.declare(req.Variables[name], name, 0)
		if err != nil {
			return compilerError(err)
		}
		decls[name] = decl
		opts = append(opts, cel.Variable(name, decl.typ))
	}
	env, err := cel.NewEnv(opts...)
	if err != nil {
		return compilerError(err)
	}
	checked, issues := env.Compile(req.Expression)
	if issues.Err() != nil {
		var out []issue
		for _, iss := range issues.Errors() {
			out = append(out, issue{iss.Message, iss.Location.Line(), iss.Location.Column()})
		}
		return reply{Errors: out}
	}
	tree := checked.NativeRep()
	output := cel.FormatCELType(checked.OutputType())
	root := tree.Expr()
	loc := tree.SourceInfo().GetStartLocation(root.ID())
	if req.Expect != "any" && req.Expect != output && output != "dyn" {
		return reply{Errors: []issue{{fmt.Sprintf("expected %s result, got %s", req.Expect, output), loc.Line(), loc.Column()}}}
	}

	// CEL maps are unordered. Restrict comprehensions to lists to keep both the
	// result and the evaluation budget independent of Go's map iteration order.
	var unordered []issue
	ast.PostOrderVisit(root, ast.NewExprVisitor(func(expr ast.Expr) {
		if expr.Kind() != ast.ComprehensionKind {
			return
		}
		iter := expr.AsComprehension().IterRange()
		if tree.GetType(iter.ID()).Kind() != types.ListKind {
			loc := tree.SourceInfo().GetStartLocation(iter.ID())
			unordered = append(unordered, issue{"factory comprehensions require a statically typed list", loc.Line(), loc.Column()})
		}
	}))
	if len(unordered) > 0 {
		return reply{Errors: unordered}
	}
	if req.Op == "check" {
		return reply{OutputType: output}
	}
	// budget.Estimator charges calls on dyn operands like their typed overloads (CEL-01).
	program, err := env.Program(checked, cel.CostLimit(maxCost), cel.CostTracking(budget.Estimator{}))
	if err != nil {
		return compilerError(err)
	}
	nextID++
	if nextID == 0 {
		nextID++
	}
	programs[nextID%programSlots] = entry{nextID, program, decls, req.Expect}
	return reply{Handle: nextID, OutputType: output}
}

func evaluate(req request) reply {
	saved := programs[req.Handle%programSlots]
	if saved.program == nil || saved.id != req.Handle {
		return failed("expired", errors.New("compiled program was evicted"))
	}
	bindings := make(map[string]any, len(req.Bindings))
	for _, name := range sortedKeys(saved.decls) {
		if supplied, ok := req.Bindings[name]; ok {
			val, err := saved.decls[name].bind(supplied, name, 0)
			if err != nil {
				return failed("invalid_bindings", err)
			}
			bindings[name] = val
		}
	}
	value, _, err := saved.program.Eval(bindings)
	if err != nil {
		var cancelled interpreter.EvalCancelledError
		if errors.As(err, &cancelled) && cancelled.Cause == interpreter.CostLimitExceeded {
			return failed("cost_limit", err)
		}
		return failed("evaluation", err)
	}
	if actual := value.Type().TypeName(); saved.expect != "any" && saved.expect != actual {
		return failed("evaluation", fmt.Errorf("expected %s result, got %s", saved.expect, actual))
	}
	budget := maxOutputBytes
	if !fitsOutput(value, &budget, 0) {
		return failed("output_limit", errors.New("CEL value exceeds output budget"))
	}
	wire, err := cel.ValueAsProto(value)
	if err != nil {
		return failed("output", err)
	}
	encoded, err := protojson.Marshal(wire)
	if err != nil {
		return failed("output", err)
	}
	if len(encoded) > maxOutputBytes {
		return failed("output_limit", errors.New("encoded CEL value exceeds 256 KiB"))
	}
	return reply{Value: encoded}
}

func compilerError(err error) reply {
	return reply{Errors: []issue{{err.Error(), 1, 0}}}
}

func failed(code string, err error) reply {
	return reply{Error: &failure{code, err.Error()}}
}
