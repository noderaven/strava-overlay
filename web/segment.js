// web/segment.js — segmentation API. `impl` is injectable so tests can supply a fake.

// Returns an object with .segment(imageData) -> Promise<{ok, modelId, alpha:Uint8Array}>.
export function createSegmenter(impl) {
  if (impl) return impl;
  const worker = new Worker(new URL('./segment.worker.js', import.meta.url), { type: 'module' });
  return {
    async segment(imageData) {
      return new Promise((resolve, reject) => {
        worker.onmessage = (e) => (e.data.ok ? resolve(e.data) : reject(new Error(e.data.error)));
        worker.onerror = (e) => reject(new Error(e.message));
        worker.postMessage({ imageData }, [imageData.data.buffer]);
      });
    },
  };
}
