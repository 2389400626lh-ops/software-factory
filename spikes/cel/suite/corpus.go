//go:build !wasm

package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"

	testpb "cel.dev/expr/conformance/test"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/encoding/prototext"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protodesc"
	"google.golang.org/protobuf/reflect/protoreflect"
	"google.golang.org/protobuf/reflect/protoregistry"
	"google.golang.org/protobuf/types/descriptorpb"
)

func main() {
	if err := exportCorpus(os.Args[1], os.Args[2]); err != nil {
		panic(err)
	}
}

func exportCorpus(dir, descriptorPath string) error {
	files, err := filepath.Glob(filepath.Join(dir, "*.textproto"))
	if err != nil || len(files) == 0 {
		return fmt.Errorf("cannot find textproto suites in %s", dir)
	}
	encoder := json.NewEncoder(os.Stdout)
	for _, path := range files {
		input, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		var file testpb.SimpleTestFile
		if err := prototext.Unmarshal(input, &file); err != nil {
			return fmt.Errorf("%s: %w", path, err)
		}
		for _, section := range file.GetSection() {
			for _, test := range section.GetTest() {
				wire, err := protojson.Marshal(test)
				if err != nil {
					return err
				}
				if err := encoder.Encode(map[string]any{
					"suite": file.GetName(), "section": section.GetName(), "test": json.RawMessage(wire),
				}); err != nil {
					return err
				}
			}
		}
	}
	set := &descriptorpb.FileDescriptorSet{}
	var paths []string
	protoregistry.GlobalFiles.RangeFiles(func(file protoreflect.FileDescriptor) bool {
		paths = append(paths, file.Path())
		return true
	})
	sort.Strings(paths)
	seen := map[string]bool{}
	var add func(string) error
	add = func(path string) error {
		if seen[path] {
			return nil
		}
		file, err := protoregistry.GlobalFiles.FindFileByPath(path)
		if err != nil {
			return err
		}
		seen[path] = true
		imports := file.Imports()
		for i := 0; i < imports.Len(); i++ {
			if err := add(imports.Get(i).Path()); err != nil {
				return err
			}
		}
		set.File = append(set.File, protodesc.ToFileDescriptorProto(file))
		return nil
	}
	for _, path := range paths {
		if err := add(path); err != nil {
			return err
		}
	}
	encoded, err := proto.Marshal(set)
	if err != nil {
		return err
	}
	return os.WriteFile(descriptorPath, encoded, 0600)
}
