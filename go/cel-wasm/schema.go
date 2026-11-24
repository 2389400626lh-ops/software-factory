package main

import (
	"encoding/json"
	"fmt"
	"math"
	"sort"

	"cel.dev/cel-go/cel"
	"cel.dev/cel-go/common/types"
	"cel.dev/cel-go/common/types/ref"
	"cel.dev/cel-go/common/types/traits"
)

type declaration struct {
	kind       string
	item       *declaration
	fields     map[string]*declaration
	additional *declaration
	typ        *cel.Type
}

type provider struct {
	types.Provider
	records map[string]*declaration
}

func (p *provider) FindStructType(name string) (*types.Type, bool) {
	if _, ok := p.records[name]; ok {
		return types.NewTypeTypeWithParam(cel.ObjectType(name)), true
	}
	return p.Provider.FindStructType(name)
}

func (p *provider) FindStructFieldNames(name string) ([]string, bool) {
	if record, ok := p.records[name]; ok {
		return sortedKeys(record.fields), true
	}
	return p.Provider.FindStructFieldNames(name)
}

func (p *provider) FindStructFieldType(name, field string) (*types.FieldType, bool) {
	record, ok := p.records[name]
	if !ok {
		return p.Provider.FindStructFieldType(name, field)
	}
	decl := record.fields[field]
	if decl == nil {
		decl = record.additional
	}
	if decl != nil {
		return &types.FieldType{
			Type: decl.typ,
			IsSet: func(obj any) bool {
				values, _ := obj.(map[string]any)
				_, ok := values[field]
				return ok
			},
			GetFrom: func(obj any) (any, error) {
				values, _ := obj.(map[string]any)
				if val, ok := values[field]; ok {
					return val, nil
				}
				return nil, fmt.Errorf("missing field %q", field)
			},
		}, true
	}
	return nil, false
}

func (p *provider) NewValue(name string, fields map[string]ref.Val) ref.Val {
	if _, ok := p.records[name]; ok {
		return types.NewErr("cannot construct factory record %s", name)
	}
	return p.Provider.NewValue(name, fields)
}

type recordValue struct {
	traits.Mapper
	typ *cel.Type
}

func (v recordValue) Type() ref.Type {
	return v.typ
}

func (v recordValue) ConvertToType(typ ref.Type) ref.Val {
	switch typ {
	case types.TypeType:
		return v.typ
	case v.typ:
		return v
	default:
		return types.NewErr("type conversion from %s to %s", v.typ, typ.TypeName())
	}
}

var scalars = map[string]*cel.Type{
	"bool": cel.BoolType, "string": cel.StringType, "int": cel.IntType, "double": cel.DoubleType,
	"dyn": cel.DynType,
}

var dynamic = &declaration{kind: "dyn", typ: cel.DynType}

func (p *provider) declare(shape any, path string, depth int) (*declaration, error) {
	if depth > 16 {
		return nil, fmt.Errorf("%s: declaration exceeds maximum depth", path)
	}
	switch shape := shape.(type) {
	case string:
		if t, ok := scalars[shape]; ok {
			return &declaration{kind: shape, typ: t}, nil
		}
	case []any:
		switch {
		case len(shape) == 1:
			item, err := p.declare(shape[0], path+"[]", depth+1)
			if err != nil {
				return nil, err
			}
			return &declaration{kind: "list", item: item, typ: cel.ListType(item.typ)}, nil
		case len(shape) == 2 && shape[0] == "map":
			value, err := p.declare(shape[1], path+".*", depth+1)
			if err != nil {
				return nil, err
			}
			return &declaration{kind: "map", additional: value, typ: cel.MapType(cel.StringType, value.typ)}, nil
		case len(shape) == 3 && shape[0] == "record":
			if fields, ok := shape[1].(map[string]any); ok {
				additional, err := p.declare(shape[2], path+".*", depth+1)
				if err != nil {
					return nil, err
				}
				return p.declareRecord(fields, additional, path, depth)
			}
		}
	case map[string]any:
		return p.declareRecord(shape, nil, path, depth)
	}
	return nil, fmt.Errorf("%s: invalid declaration", path)
}

func (p *provider) declareRecord(shape map[string]any, additional *declaration, path string, depth int) (*declaration, error) {
	fields := make(map[string]*declaration, len(shape))
	for _, name := range sortedKeys(shape) {
		field, err := p.declare(shape[name], path+"."+name, depth+1)
		if err != nil {
			return nil, err
		}
		fields[name] = field
	}
	// Allocate opaque type names so nested field paths cannot collide with declarations.
	name := fmt.Sprintf("factory.Record%d", len(p.records))
	record := &declaration{kind: "record", fields: fields, additional: additional, typ: cel.ObjectType(name)}
	p.records[name] = record
	return record, nil
}

func (d *declaration) bind(value any, path string, depth int) (any, error) {
	if depth > 64 {
		return nil, fmt.Errorf("%s: binding exceeds maximum depth", path)
	}
	switch d.kind {
	case "dyn":
		switch input := value.(type) {
		case nil, bool, string:
			return input, nil
		case json.Number:
			f, err := input.Float64()
			if err == nil {
				if isSafeInteger(f) {
					return int64(f), nil
				}
				return f, nil
			}
		case []any:
			return bindList(input, dynamic, path, depth)
		case map[string]any:
			return bindFields(input, nil, dynamic, path, depth)
		}
	case "bool":
		if b, ok := value.(bool); ok {
			return b, nil
		}
	case "string":
		if s, ok := value.(string); ok {
			return s, nil
		}
	case "int":
		if n, ok := value.(json.Number); ok {
			f, err := n.Float64()
			if err == nil && isSafeInteger(f) {
				return int64(f), nil
			}
		}
	case "double":
		if n, ok := value.(json.Number); ok {
			f, err := n.Float64()
			if err == nil {
				return f, nil
			}
		}
	case "list":
		if input, ok := value.([]any); ok {
			return bindList(input, d.item, path, depth)
		}
	case "map":
		if input, ok := value.(map[string]any); ok {
			return bindFields(input, nil, d.additional, path, depth)
		}
	case "record":
		if input, ok := value.(map[string]any); ok {
			fields, err := bindFields(input, d.fields, d.additional, path, depth)
			if err != nil {
				return nil, err
			}
			return recordValue{Mapper: types.NewStringInterfaceMap(types.DefaultTypeAdapter, fields), typ: d.typ}, nil
		}
	}
	return nil, fmt.Errorf("%s: expected %s", path, d.kind)
}

func isSafeInteger(f float64) bool {
	return math.Trunc(f) == f && math.Abs(f) <= (1<<53)-1
}

func bindList(input []any, item *declaration, path string, depth int) ([]any, error) {
	list := make([]any, len(input))
	for i, value := range input {
		bound, err := item.bind(value, fmt.Sprintf("%s[%d]", path, i), depth+1)
		if err != nil {
			return nil, err
		}
		list[i] = bound
	}
	return list, nil
}

func bindFields(input map[string]any, fields map[string]*declaration, additional *declaration, path string, depth int) (map[string]any, error) {
	bound := make(map[string]any)
	for _, name := range sortedKeys(input) {
		field := fields[name]
		if field == nil {
			field = additional
		}
		if field == nil {
			continue
		}
		value, err := field.bind(input[name], path+"."+name, depth+1)
		if err != nil {
			return nil, err
		}
		bound[name] = value
	}
	return bound, nil
}

func sortedKeys[V any](values map[string]V) []string {
	keys := make([]string, 0, len(values))
	for key := range values {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	return keys
}
