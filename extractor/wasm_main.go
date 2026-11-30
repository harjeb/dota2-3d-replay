//go:build js && wasm

package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"syscall/js"
	"time"
)

// This is the WebAssembly entry point: the same extractor, driven from JavaScript.
//
// The host runs it inside a Web Worker, because the extraction is a tight CPU loop for tens
// of seconds and Go's wasm runtime cannot yield mid-callback. Output goes to a memStore, so
// no filesystem is touched — the host reads the chunks back out of the result object.
//
//	importObject -> globalThis.dota3dExtract(replayBytes, options) -> result
//
//	options: { hz?, chunkSec?, matchId?, demName?, onProgress?(gameSeconds) }
//	result:  { ok: true, manifestJson, summaryJson,
//	           files: { "manifest.json": Uint8Array, "chunks/chunk_000.json.gz": Uint8Array } }
//	         | { ok: false, error }

const wasmOutDir = ""

// extractFn is held at package scope: a js.Func that is only referenced by a local would be
// garbage collected and the host would call into freed memory.
var extractFn js.Func

func main() {
	extractFn = js.FuncOf(dota3dExtract)
	js.Global().Set("dota3dExtract", extractFn)
	js.Global().Set("dota3dExtractorVersion", js.ValueOf("dota2-3d-replay/wasm-1"))
	// Keep the instance alive; the host calls the export on its own schedule.
	select {}
}

// dota3dExtract is the single exported entry point.
func dota3dExtract(_ js.Value, args []js.Value) (result any) {
	defer func() {
		if r := recover(); r != nil {
			result = failure("extractor crashed: " + describePanic(r))
		}
	}()

	if len(args) == 0 || args[0].Type() != js.TypeObject {
		return failure("missing replay bytes (expected a Uint8Array)")
	}
	dem := args[0]
	if dem.Get("length").Int() == 0 {
		return failure("replay is empty")
	}

	opts := map[string]any{}
	var progress js.Value
	if len(args) > 1 && args[1].Type() == js.TypeObject {
		options := args[1]
		progress = options.Get("onProgress")
		if v := options.Get("hz"); v.Type() == js.TypeNumber {
			opts["hz"] = v.Int()
		}
		if v := options.Get("chunkSec"); v.Type() == js.TypeNumber {
			opts["chunkSec"] = v.Int()
		}
		if v := options.Get("matchId"); v.Type() == js.TypeNumber {
			opts["matchId"] = uint64(v.Float())
		}
		if v := options.Get("demName"); v.Type() == js.TypeString {
			opts["demName"] = v.String()
		}
	}

	raw := make([]byte, dem.Get("length").Int())
	js.CopyBytesToGo(raw, dem)

	var onProgress func(float64)
	if progress.Type() == js.TypeFunction {
		onProgress = func(gameSeconds float64) {
			// A misbehaving host callback must never abort a long extraction.
			defer func() { _ = recover() }()
			progress.Invoke(gameSeconds)
		}
	}

	br := bufio.NewReaderSize(bytes.NewReader(raw), 256*1024)
	reader, cleanup, format, size, err := sniffReplayStream(br, int64(len(raw)))
	if err != nil {
		return failure(err.Error())
	}
	defer cleanup()

	store := newMemStore()
	started := time.Now()
	manifest, err := extractStream(
		reader,
		format,
		size,
		wasmOutDir,
		store,
		intOption(opts, "hz", 5),
		intOption(opts, "chunkSec", 30),
		uint64Option(opts, "matchId", 0),
		stringOption(opts, "demName", "replay.dem"),
		onProgress,
	)
	if err != nil {
		return failure(err.Error())
	}

	files := store.Snapshot()
	fileObj := js.Global().Get("Object").New()
	for name, data := range files {
		buf := js.Global().Get("Uint8Array").New(len(data))
		js.CopyBytesToJS(buf, data)
		fileObj.Set(name, buf)
	}

	manifestBytes, err := json.Marshal(manifest)
	if err != nil {
		return failure(err.Error())
	}
	summaryBytes, err := json.Marshal(summarize(manifest, time.Since(started)))
	if err != nil {
		return failure(err.Error())
	}

	out := js.Global().Get("Object").New()
	out.Set("ok", true)
	out.Set("format", format)
	out.Set("manifestJson", string(manifestBytes))
	out.Set("summaryJson", string(summaryBytes))
	out.Set("files", fileObj)
	return out
}

func failure(message string) js.Value {
	out := js.Global().Get("Object").New()
	out.Set("ok", false)
	out.Set("error", message)
	return out
}

func describePanic(r any) string {
	if err, ok := r.(error); ok {
		return err.Error()
	}
	if s, ok := r.(string); ok {
		return s
	}
	return "unknown panic"
}

func intOption(opts map[string]any, key string, fallback int) int {
	if v, ok := opts[key].(int); ok {
		return v
	}
	return fallback
}

func uint64Option(opts map[string]any, key string, fallback uint64) uint64 {
	if v, ok := opts[key].(uint64); ok {
		return v
	}
	return fallback
}

func stringOption(opts map[string]any, key, fallback string) string {
	if v, ok := opts[key].(string); ok && v != "" {
		return v
	}
	return fallback
}
