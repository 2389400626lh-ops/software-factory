package main

import (
	"cel.dev/cel-go/common/types"
	"cel.dev/cel-go/common/types/ref"
	"cel.dev/cel-go/common/types/traits"
)

// The evaluator charges for operations. Materializing a shared value can
// expand it much further. Bound the walk before encoding it as protobuf JSON.
func fitsOutput(value ref.Val, budget *int, depth int) bool {
	*budget -= 32 // Scalar or collection overhead, including map keys.
	if *budget < 0 || depth > 64 {
		return false
	}
	switch value := value.(type) {
	case types.String:
		*budget -= len(value)
	case types.Bytes:
		*budget -= len(value)
	case traits.Lister:
		for it := value.Iterator(); it.HasNext() == types.True; {
			if !fitsOutput(it.Next(), budget, depth+1) {
				return false
			}
		}
	case traits.Mapper:
		for it := value.Iterator(); it.HasNext() == types.True; {
			key := it.Next()
			if !fitsOutput(key, budget, depth+1) || !fitsOutput(value.Get(key), budget, depth+1) {
				return false
			}
		}
	}
	return *budget >= 0
}
