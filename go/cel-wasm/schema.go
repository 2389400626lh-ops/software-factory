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
	kind   string
	item   *declaration
	fields map[string]*declaration
	typ    *cel.Type
}

type provider struct {
	types.Provider
	records map[string]map[string]*declaration
}

func (p *provider) FindStructType(name string) (*types.Type, bool) {
	if _, ok := p.records[name]; ok {
		return types.NewTypeTypeWithParam(cel.ObjectType(name)), true
	}
	return p.Provider.FindStructType(name)
}

func (p *provider) FindStructFieldNames(name string) ([]string, bool) {
	if fields, ok := p.records[name]; ok {
		return sortedKeys(fields), true
	}
	return p.Provider.FindStructFieldNames(name)
}

func (p *provider) FindStructFieldType(name, field string) (*types.FieldType, bool) {
	fields, record := p.records[name]
	if !record {
		return p.Provider.FindStructFieldType(name, field)
	}
	if decl, ok := fields[field]; ok {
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
}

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
		if len(shape) == 1 {
			item, err := p.declare(shape[0], path+"[]", depth+1)
			if err != nil {
				return nil, err
			}
			return &declaration{kind: "list", item: item, typ: cel.ListType(item.typ)}, nil
		}
	case map[string]any:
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
		p.records[name] = fields
		return &declaration{kind: "record", fields: fields, typ: cel.ObjectType(name)}, nil
	}
	return nil, fmt.Errorf("%s: invalid declaration", path)
}

func (d *declaration) bind(value any, path string) (any, error) {
	switch d.kind {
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
			if err == nil && math.Trunc(f) == f && math.Abs(f) <= (1<<53)-1 {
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
			list := make([]any, len(input))
			for i, item := range input {
				bound, err := d.item.bind(item, fmt.Sprintf("%s[%d]", path, i))
				if err != nil {
					return nil, err
				}
				list[i] = bound
			}
			return list, nil
		}
	case "record":
		if input, ok := value.(map[string]any); ok {
			fields := make(map[string]any, len(d.fields))
			for _, name := range sortedKeys(d.fields) {
				if field, ok := input[name]; ok {
					bound, err := d.fields[name].bind(field, path+"."+name)
					if err != nil {
						return nil, err
					}
					fields[name] = bound
				}
			}
			return recordValue{Mapper: types.NewStringInterfaceMap(types.DefaultTypeAdapter, fields), typ: d.typ}, nil
		}
	}
	return nil, fmt.Errorf("%s: expected %s", path, d.kind)
}

func sortedKeys[V any](values map[string]V) []string {
	keys := make([]string, 0, len(values))
	for key := range values {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	return keys
}
