/// <reference lib="webworker" />

/**
 * Web Worker that runs the WebAssembly extractor off the main thread.
 *
 * A 35 minute replay takes ~40 s of tight CPU inside `dota3dExtract`; Go's wasm runtime
 * cannot yield mid-callback, so running it on the main thread would freeze the tab. Here it
 * is free to block, and the only cross-thread traffic is progress ticks and the finished
 * chunks (moved, not copied).
 */

interface ExtractRequest {
  type: 'extract';
  id: number;
  bytes: ArrayBuffer;
  hz: number;
  chunkSec: number;
  matchId: number;
  demName: string;
}

interface WireFile {
  name: string;
  bytes: Uint8Array;
}

const WASM_BASE = `${import.meta.env.BASE_URL}wasm/`;

interface GoRuntime {
  Go: new () => {
    importObject: WebAssembly.Imports;
    run(instance: WebAssembly.Instance): Promise<void>;
  };
  dota3dExtract: (
    bytes: Uint8Array,
    options: {
      hz: number;
      chunkSec: number;
      matchId: number;
      demName: string;
      onProgress?: (gameSeconds: number) => void;
    },
  ) => {
    ok: boolean;
    error?: string;
    manifestJson: string;
    summaryJson: string;
    files: Record<string, Uint8Array>;
  };
}

let runtimePromise: Promise<GoRuntime> | null = null;

async function loadRuntime(): Promise<GoRuntime> {
  if (runtimePromise) return runtimePromise;
  runtimePromise = (async () => {
    // wasm_exec.js is a classic script that installs `Go` on the global object. A module
    // worker has no importScripts(), so run it through an indirect eval in global scope.
    const shimSource = await fetch(`${WASM_BASE}wasm_exec.js`).then((res) => {
      if (!res.ok) throw new Error(`wasm_exec.js: HTTP ${res.status}`);
      return res.text();
    });
    (0, eval)(shimSource);

    const globalScope = globalThis as unknown as GoRuntime;
    if (typeof globalScope.Go !== 'function') {
      throw new Error('wasm_exec.js did not define the Go runtime');
    }

    const wasmResponse = await fetch(`${WASM_BASE}dota3d-extract.wasm`);
    if (!wasmResponse.ok) {
      throw new Error(`dota3d-extract.wasm: HTTP ${wasmResponse.status}`);
    }
    for (const [key, value] of wasmResponse.headers) {
      if (key.toLowerCase() === 'content-type' && value.includes('text/html')) {
        throw new Error('dota3d-extract.wasm was served as HTML (check the static file mapping)');
      }
    }

    const go = new globalScope.Go();
    const { instance } = await WebAssembly.instantiate(await wasmResponse.arrayBuffer(), go.importObject);
    // Intentionally not awaited: the Go side blocks in main() and stays callable.
    void go.run(instance);

    const deadline = Date.now() + 15_000;
    while (typeof globalScope.dota3dExtract !== 'function') {
      if (Date.now() > deadline) throw new Error('extractor export never appeared');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return globalScope;
  })();
  return runtimePromise;
}

// Warm the runtime up as soon as the worker starts, so a later extraction is not paying for
// the 33 MB wasm download and compile while the user waits on a progress bar.
void loadRuntime().then(
  () => self.postMessage({ type: 'ready' }),
  (err: unknown) => self.postMessage({ type: 'warmup-error', message: String(err) }),
);

self.onmessage = async (event: MessageEvent<ExtractRequest>) => {
  const request = event.data;
  if (request?.type !== 'extract') return;

  try {
    const runtime = await loadRuntime();
    const result = runtime.dota3dExtract(new Uint8Array(request.bytes), {
      hz: request.hz,
      chunkSec: request.chunkSec,
      matchId: request.matchId,
      demName: request.demName,
      onProgress: (gameSeconds) => {
        self.postMessage({ type: 'progress', id: request.id, gameSeconds });
      },
    });

    if (!result.ok) {
      throw new Error(result.error || 'extraction failed');
    }

    const files: WireFile[] = Object.keys(result.files).map((name) => ({
      name,
      bytes: result.files[name],
    }));

    self.postMessage(
      {
        type: 'done',
        id: request.id,
        manifestJson: result.manifestJson,
        summaryJson: result.summaryJson,
        files,
      },
      // Hand the chunk buffers over instead of structured-cloning ~28 MB.
      files.map((file) => file.bytes.buffer as ArrayBuffer),
    );
  } catch (err) {
    self.postMessage({
      type: 'error',
      id: request.id,
      message: err instanceof Error ? err.message : String(err),
    });
  }
};
