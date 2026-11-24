//go:build wasm

package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"slices"
	_ "time/tzdata"

	"agentrail.dev/cel-wasm/bridge"
	"cel.dev/cel-go/cel"
	"cel.dev/cel-go/common/types"
	"cel.dev/cel-go/ext"
	celpb "cel.dev/expr"
	testpb "cel.dev/expr/conformance/test"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"

	"google.golang.org/protobuf/reflect/protoregistry"
	"google.golang.org/protobuf/types/known/fieldmaskpb"
)

type testCase struct {
	Suite string
	Test  json.RawMessage
}

//go:wasmexport reserve
func reserve(size uint32) uint32 { return bridge.Reserve(size) }

//go:wasmexport call
func call() uint32 { return bridge.Call(handle) }

//go:wasmexport response
func response() uint32 { return bridge.Response() }

func main() {}

func handle(input []byte) any {
	var item testCase
	if err := json.Unmarshal(input, &item); err != nil {
		return err.Error()
	}
	var test testpb.SimpleTest
	if err := protojson.Unmarshal(item.Test, &test); err != nil {
		return err.Error()
	}
	// An empty string means pass. Preserve the failure stage for the report.
	return run(item.Suite, &test)
}

func run(suite string, test *testpb.SimpleTest) string {
	registry, err := types.NewRegistry(append(fixtures, &fieldmaskpb.FieldMask{})...)
	if err != nil {
		return "setup: " + err.Error()
	}
	protoregistry.GlobalFiles.RangeFiles(func(f protoreflect.FileDescriptor) bool {
		if f.Package() == "cel.expr.conformance.proto2" {
			err = registry.RegisterDescriptor(f)
		}
		return err == nil
	})
	if err != nil {
		return "setup: " + err.Error()
	}
	opts := []cel.EnvOption{
		cel.Container(test.GetContainer()), cel.CustomTypeAdapter(registry), cel.CustomTypeProvider(registry),
		cel.CrossTypeNumericComparisons(true), cel.EnableIdentifierEscapeSyntax(), cel.DefaultUTCTimeZone(true),
		cel.OptionalTypes(),
	}
	switch suite {
	case "bindings_ext", "block_ext":
		opts = append(opts, ext.Bindings())
	case "encoders_ext":
		opts = append(opts, ext.Encoders())
	case "lists_ext":
		opts = append(opts, ext.Lists())
	case "macros2":
		opts = append(opts, ext.TwoVarComprehensions())
	case "math_ext":
		opts = append(opts, ext.Math())
	case "network_ext":
		opts = append(opts, ext.Network())
	case "proto2_ext":
		opts = append(opts, ext.Protos())
	case "sets_ext":
		opts = append(opts, ext.Sets())
	case "string_ext":
		if test.GetLocale() == "" {
			opts = append(opts, ext.Strings())
		} else {
			opts = append(opts, ext.Strings(ext.StringsLocale(test.GetLocale())))
		}
	}
	if test.GetDisableMacros() {
		opts = append(opts, cel.ClearMacros())
	}
	for _, decl := range test.GetTypeEnv() {
		opt, err := cel.ProtoAsDeclaration(decl)
		if err != nil {
			return "declaration: " + err.Error()
		}
		opts = append(opts, opt)
	}
	env, err := cel.NewEnv(opts...)
	if err != nil {
		return "setup: " + err.Error()
	}
	expr, issues := env.Parse(test.GetExpr())
	if issues.Err() != nil {
		return "parse: " + issues.Err().Error()
	}
	if !test.GetDisableCheck() {
		expr, issues = env.Check(expr)
		if issues.Err() != nil {
			return "check: " + issues.Err().Error()
		}
	}
	if expected := test.GetTypedResult().GetDeducedType(); expected != nil {
		want, err := types.ProtoAsType(expected)
		if err != nil || !expr.OutputType().IsEquivalentType(want) {
			return fmt.Sprintf("output type: got %s, want %v", expr.OutputType(), want)
		}
	}
	if test.GetCheckOnly() {
		return ""
	}
	program, err := env.Program(expr, cel.CostLimit(1_000_000))
	if err != nil {
		return "plan: " + err.Error()
	}
	bindings := make(map[string]any, len(test.GetBindings()))
	for name, binding := range test.GetBindings() {
		value, err := cel.ProtoAsValue(registry, binding.GetValue())
		if err != nil {
			return "binding: " + err.Error()
		}
		bindings[name] = value
	}
	got, _, err := program.Eval(bindings)
	if test.GetEvalError() != nil || test.GetAnyEvalErrors() != nil {
		if err != nil {
			return ""
		}
		return "evaluation succeeded, wanted an error"
	}
	if err != nil {
		return "eval: " + err.Error()
	}
	want := test.GetValue()
	if typed := test.GetTypedResult(); typed != nil {
		want = typed.GetResult()
	}
	if want == nil {
		want = &celpb.Value{Kind: &celpb.Value_BoolValue{BoolValue: true}}
	}
	actual, err := cel.ValueAsProto(got)
	if err != nil {
		return "output: " + err.Error()
	}
	// Canonicalize both through the value adapter (notably WKT / proto Any values).
	expected, err := cel.ProtoAsValue(registry, want)
	if err != nil {
		return "expected binding: " + err.Error()
	}
	want, err = cel.ValueAsProto(expected)
	if err != nil {
		return "expected output: " + err.Error()
	}
	canonicalize(actual)
	canonicalize(want)
	if !proto.Equal(actual, want) {
		return fmt.Sprintf("result: got %v, want %v", actual, want)
	}
	return ""
}

func canonicalize(value *celpb.Value) {
	// Any wraps raw wire bytes, which can encode the same protobuf map in
	// different orders. Compare its canonical message representation.
	if object := value.GetObjectValue(); object != nil {
		if decoded, err := object.UnmarshalNew(); err == nil {
			encoded, err := (proto.MarshalOptions{Deterministic: true}).Marshal(decoded)
			if err == nil {
				object.Value = encoded
			}
		}
	}
	for _, element := range value.GetListValue().GetValues() {
		canonicalize(element)
	}
	entries := value.GetMapValue().GetEntries()
	for _, entry := range entries {
		canonicalize(entry.GetKey())
		canonicalize(entry.GetValue())
	}
	marshal := proto.MarshalOptions{Deterministic: true}
	slices.SortFunc(entries, func(a, b *celpb.MapValue_Entry) int {
		left, _ := marshal.Marshal(a.GetKey())
		right, _ := marshal.Marshal(b.GetKey())
		return bytes.Compare(left, right)
	})
}
