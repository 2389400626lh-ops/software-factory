// Package budget charges the CEL calls that cel-go resolves only at run time.
//
// When the checker knows an operand's type, it records one overload for the call, and cel-go's
// runtime cost tracker charges that overload by the size of its operands: concatenating two
// strings costs a tenth of their combined length. When an operand is `dyn`, the checker records
// every candidate overload, the interpreter dispatches by name at run time, and the tracker sees
// no overload ID, so it charges 1 whatever the size. `size(p.s + p.s + ...)` over a large dynamic
// string could then build megabytes under the limit (P1-R1b CEL-01).
//
// Estimator charges such calls exactly as cel-go charges the overload the values select, and
// leaves every call with a known overload to cel-go, so statically typed expressions cost what
// they always did.
package budget

import (
	"cel.dev/cel-go/common"
	"cel.dev/cel-go/common/cost"
	"cel.dev/cel-go/common/operators"
	"cel.dev/cel-go/common/overloads"
	"cel.dev/cel-go/common/types"
	"cel.dev/cel-go/common/types/ref"
	"cel.dev/cel-go/common/types/traits"
)

// Estimator implements interpreter.ActualCostEstimator.
type Estimator struct{}

// CallCost returns nil (cel-go's own charge) for calls with a resolved overload and for calls
// whose operands select a constant-cost overload; otherwise the size-based charge.
func (Estimator) CallCost(function, overloadID string, args []ref.Val, _ ref.Val) *uint64 {
	if overloadID != "" {
		return nil
	}
	var charge uint64
	switch {
	case function == operators.Add && sameText(args):
		// overloads.AddString, overloads.AddBytes
		charge = cost.SafeMultiplyByFactor(cost.SafeAdd(size(args[0]), size(args[1])), common.StringTraversalCostFactor)
	case isOrdering(function) && sameText(args):
		// overloads.LessString and the other string and bytes orderings
		charge = cost.SafeMultiplyByFactor(min(size(args[0]), size(args[1])), common.StringTraversalCostFactor)
	case (function == operators.In || function == operators.OldIn) && len(args) == 2 && args[1].Type() == types.ListType:
		// overloads.InList
		charge = size(args[1])
	case function == overloads.TypeConvertString && len(args) == 1 && args[0].Type() == types.BytesType,
		function == overloads.TypeConvertBytes && len(args) == 1 && args[0].Type() == types.StringType:
		// overloads.BytesToString, overloads.StringToBytes
		charge = cost.SafeMultiplyByFactor(size(args[0]), common.StringTraversalCostFactor)
	case (function == overloads.StartsWith || function == overloads.EndsWith) && bothStrings(args):
		charge = cost.SafeMultiplyByFactor(size(args[1]), common.StringTraversalCostFactor)
	case function == overloads.Contains && bothStrings(args):
		charge = cost.SafeMultiply(
			cost.SafeMultiplyByFactor(size(args[0]), common.StringTraversalCostFactor),
			cost.SafeMultiplyByFactor(size(args[1]), common.StringTraversalCostFactor))
	case function == overloads.Matches && bothStrings(args):
		text := cost.SafeMultiplyByFactor(cost.SafeAdd(1, size(args[0])), common.StringTraversalCostFactor)
		pattern := cost.SafeMultiplyByFactor(size(args[1]), common.RegexStringLengthCostFactor)
		charge = cost.SafeMultiply(text, pattern)
	default:
		return nil
	}
	return &charge
}

func isOrdering(function string) bool {
	switch function {
	case operators.Less, operators.LessEquals, operators.Greater, operators.GreaterEquals:
		return true
	}
	return false
}

// sameText reports two operands that are both strings or both bytes.
func sameText(args []ref.Val) bool {
	if len(args) != 2 || args[0].Type() != args[1].Type() {
		return false
	}
	return args[0].Type() == types.StringType || args[0].Type() == types.BytesType
}

func bothStrings(args []ref.Val) bool {
	return len(args) == 2 && args[0].Type() == types.StringType && args[1].Type() == types.StringType
}

func size(value ref.Val) uint64 {
	if sized, ok := value.(traits.Sizer); ok {
		if n, ok := sized.Size().(types.Int); ok && n >= 0 {
			return uint64(n)
		}
	}
	return 1
}
