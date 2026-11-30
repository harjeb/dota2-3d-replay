//go:build !js || !wasm

package main

import "os"

// main is the native entry point. The WebAssembly build replaces it with wasm_main.go.
func main() {
	os.Exit(runCLI(os.Args[1:]))
}
