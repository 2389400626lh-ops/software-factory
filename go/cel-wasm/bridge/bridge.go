// Package bridge holds the JSON buffers shared with the Wasm host.
package bridge

import (
	"encoding/json"
	"unsafe"
)

var request, response []byte

func Reserve(size uint32) uint32 {
	request = make([]byte, size)
	return address(request)
}

func Call(handle func([]byte) any) uint32 {
	var err error
	response, err = json.Marshal(handle(request))
	request = nil
	if err != nil {
		response, _ = json.Marshal(map[string]string{"failure": err.Error()})
	}
	return uint32(len(response))
}

func Response() uint32 {
	return address(response)
}

func address(buf []byte) uint32 {
	return uint32(uintptr(unsafe.Pointer(unsafe.SliceData(buf))))
}
