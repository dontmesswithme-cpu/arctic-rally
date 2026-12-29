/// <reference lib="webworker" />

export interface CullingJobRequest {
  id: number;
  type: 'distance_cull';
  positions: Float32Array;
  camX: number;
  camY: number;
  camZ: number;
  minDistSq: number;
  maxDistSq: number;
}

export interface CullingJobResponse {
  id: number;
  indices: Int32Array;
  count: number;
  elapsedMs: number;
}

self.onmessage = (evt: MessageEvent<CullingJobRequest>) => {
  const msg = evt.data;
  if (msg.type !== 'distance_cull') return;

  const t0 = performance.now();
  const pos = msg.positions;
  const n = Math.floor(pos.length / 3);
  const out = new Int32Array(n);
  let count = 0;

  const cx = msg.camX;
  const cy = msg.camY;
  const cz = msg.camZ;
  const minSq = msg.minDistSq;
  const maxSq = msg.maxDistSq;

  for (let i = 0; i < n; i++) {
    const i3 = i * 3;
    const dx = pos[i3] - cx;
    const dy = pos[i3 + 1] - cy;
    const dz = pos[i3 + 2] - cz;
    const dSq = dx * dx + dy * dy + dz * dz;
    if (dSq >= minSq && dSq <= maxSq) {
      out[count++] = i;
    }
  }

  const trimmed = out.subarray(0, count);
  const resp: CullingJobResponse = {
    id: msg.id,
    indices: trimmed,
    count,
    elapsedMs: performance.now() - t0,
  };
  (self as unknown as DedicatedWorkerGlobalScope).postMessage(resp, [trimmed.buffer]);
};
