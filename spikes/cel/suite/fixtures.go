package main

import (
	pb2 "cel.dev/expr/conformance/proto2"
	pb3 "cel.dev/expr/conformance/proto3"
)

var fixtures = []any{
	&pb2.TestAllTypes{}, &pb2.NestedTestAllTypes{},
	&pb3.TestAllTypes{}, &pb3.NestedTestAllTypes{},
}
