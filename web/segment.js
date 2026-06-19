// web/segment.js — segmentation API. `impl` is injectable so tests can supply a fake.

// Returns an object with .segment(imageData) -> Promise<{ok, modelId, alpha:Uint8Array}>.
export function createSegmenter(impl) {
  if (impl) return impl;
  const worker = new Worker(new URL('./segment.worker.js', import.meta.url), { type: 'module' });
  return {
    async segment(imageData) {
      // Per-call scoped listeners: assigning worker.onmessage/onerror would let a
      // second concurrent call clobber the first call's handlers (leaking its promise).
      return new Promise((resolve, reject) => {
        const cleanup = () => {
          worker.removeEventListener('message', onMsg);
          worker.removeEventListener('error', onErr);
        };
        const onMsg = (e) => { cleanup(); e.data.ok ? resolve(e.data) : reject(new Error(e.data.error)); };
        const onErr = (e) => { cleanup(); reject(new Error(e.message)); };
        worker.addEventListener('message', onMsg);
        worker.addEventListener('error', onErr);
        worker.postMessage({ imageData }, [imageData.data.buffer]);
      });
    },
  };
}
