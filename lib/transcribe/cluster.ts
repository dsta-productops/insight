/**
 * Speaker clustering over short-chunk voice embeddings. Pure maths, no I/O.
 *
 * Why this exists: the sherpa-onnx diarizer clusters whole turns with a fixed
 * rule, which blurs turns that hold two voices and guesses the speaker count
 * badly. Embedding short chunks (≤ 2.5 s) and clustering them spectrally was
 * ~10 points more accurate on held-out multi-speaker test files — see
 * insight-test-audio/eval (exp_cluster2.py) and AI_HANDOFF.md.
 *
 *   estimateSpeakerCount — average-linkage dendrogram cut, counting only
 *     clusters holding ≥ 8 % of the chunks (so a stray fragment isn't a speaker)
 *   spectralCluster      — normalised spectral clustering into k groups
 *
 * Embeddings must be L2-normalised (cosine geometry).
 */

/** Cosine similarity matrix of unit vectors, flattened n×n. */
function similarity(V: Float32Array[]): Float64Array {
  const n = V.length;
  const S = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    for (let j = i; j < n; j++) {
      let d = 0;
      const a = V[i];
      const b = V[j];
      for (let t = 0; t < a.length; t++) d += a[t] * b[t];
      S[i * n + j] = d;
      S[j * n + i] = d;
    }
  }
  return S;
}

/**
 * Number of speakers: average-linkage (UPGMA) on cosine distance, cut at
 * `threshold`, counting clusters with at least `minFrac` of the chunks.
 * Nearest-neighbour-chain algorithm, O(n²).
 */
export function estimateSpeakerCount(
  V: Float32Array[],
  threshold = 0.7,
  minFrac = 0.08,
): number {
  const n = V.length;
  if (n <= 1) return n;
  const S = similarity(V);
  const D = new Float64Array(n * n);
  for (let i = 0; i < n * n; i++) D[i] = 1 - S[i];

  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (x: number): number => {
    while (parent[x] !== x) x = parent[x] = parent[parent[x]];
    return x;
  };
  const size = new Float64Array(n).fill(1);
  const active = new Uint8Array(n).fill(1);
  let remaining = n;
  const chain: number[] = [];

  while (remaining > 1) {
    if (chain.length === 0) {
      for (let i = 0; i < n; i++) if (active[i]) { chain.push(i); break; }
    }
    for (;;) {
      const a = chain[chain.length - 1];
      const prev = chain.length > 1 ? chain[chain.length - 2] : -1;
      let best = -1;
      let bestD = Infinity;
      for (let k = 0; k < n; k++) {
        if (!active[k] || k === a) continue;
        const d = D[a * n + k];
        if (d < bestD || (d === bestD && k === prev)) {
          bestD = d;
          best = k;
        }
      }
      if (best === prev) {
        chain.pop();
        chain.pop();
        // Merge a into prev (UPGMA update), record the union if under the cut.
        const b = prev;
        if (bestD <= threshold) parent[find(a)] = find(b);
        const na = size[a];
        const nb = size[b];
        for (let k = 0; k < n; k++) {
          if (!active[k] || k === a || k === b) continue;
          const d = (na * D[a * n + k] + nb * D[b * n + k]) / (na + nb);
          D[b * n + k] = d;
          D[k * n + b] = d;
        }
        size[b] = na + nb;
        active[a] = 0;
        remaining--;
        break;
      }
      chain.push(best);
    }
  }

  const counts = new Map<number, number>();
  for (let i = 0; i < n; i++) counts.set(find(i), (counts.get(find(i)) ?? 0) + 1);
  let k = 0;
  for (const c of counts.values()) if (c >= minFrac * n) k++;
  return Math.max(1, k);
}

/** Small seeded PRNG so a given recording always clusters the same way. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** k-means (k-means++ init, best of `restarts`) over rows of X (n × d). */
function kmeans(X: Float64Array[], k: number, restarts: number, seed: number): number[] {
  const n = X.length;
  const d = X[0].length;
  const rnd = mulberry32(seed);
  const dist2 = (a: Float64Array, b: Float64Array) => {
    let s = 0;
    for (let t = 0; t < d; t++) {
      const x = a[t] - b[t];
      s += x * x;
    }
    return s;
  };
  let bestLabels: number[] = new Array(n).fill(0);
  let bestInertia = Infinity;
  for (let r = 0; r < restarts; r++) {
    const centers: Float64Array[] = [Float64Array.from(X[Math.floor(rnd() * n)])];
    const nearest = new Float64Array(n).fill(Infinity);
    while (centers.length < k) {
      let total = 0;
      for (let i = 0; i < n; i++) {
        nearest[i] = Math.min(nearest[i], dist2(X[i], centers[centers.length - 1]));
        total += nearest[i];
      }
      let pick = n - 1;
      if (total > 0) {
        let u = rnd() * total;
        for (let i = 0; i < n; i++) {
          u -= nearest[i];
          if (u <= 0) { pick = i; break; }
        }
      }
      centers.push(Float64Array.from(X[pick]));
    }
    let labels = new Array<number>(n).fill(-1);
    for (let it = 0; it < 100; it++) {
      let changed = false;
      for (let i = 0; i < n; i++) {
        let bj = 0;
        let bd = Infinity;
        for (let j = 0; j < k; j++) {
          const dd = dist2(X[i], centers[j]);
          if (dd < bd) { bd = dd; bj = j; }
        }
        if (labels[i] !== bj) { labels[i] = bj; changed = true; }
      }
      if (!changed) break;
      const sums = centers.map(() => new Float64Array(d));
      const cnt = new Array<number>(k).fill(0);
      for (let i = 0; i < n; i++) {
        cnt[labels[i]]++;
        for (let t = 0; t < d; t++) sums[labels[i]][t] += X[i][t];
      }
      for (let j = 0; j < k; j++) {
        if (cnt[j] > 0) for (let t = 0; t < d; t++) centers[j][t] = sums[j][t] / cnt[j];
      }
    }
    let inertia = 0;
    for (let i = 0; i < n; i++) inertia += dist2(X[i], centers[labels[i]]);
    if (inertia < bestInertia) { bestInertia = inertia; bestLabels = labels; }
  }
  return bestLabels;
}

/**
 * Normalised spectral clustering into k groups (Ng–Jordan–Weiss / sklearn
 * `SpectralClustering(affinity="precomputed")` equivalent): affinity =
 * clipped cosine similarity, embed with the top-k eigenvectors of
 * D^-1/2 A D^-1/2 (found by subspace iteration), then k-means.
 */
export function spectralCluster(V: Float32Array[], k: number): number[] {
  const n = V.length;
  if (k <= 1 || n <= k) return k <= 1 ? new Array(n).fill(0) : V.map((_, i) => i);
  const S = similarity(V);
  const A = new Float64Array(n * n);
  const deg = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      if (i === j) continue; // scipy's laplacian ignores the diagonal
      const a = Math.min(1, Math.max(0, S[i * n + j]));
      A[i * n + j] = a;
      deg[i] += a;
    }
  }
  const dinv = Float64Array.from(deg, (d) => (d > 0 ? 1 / Math.sqrt(d) : 0));
  // M + I (eigenvalues in [0, 2]) so the largest are the ones we want.
  const M = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) M[i * n + j] = dinv[i] * A[i * n + j] * dinv[j] + (i === j ? 1 : 0);
  }

  const m = Math.min(n, k + 4); // oversample for faster convergence
  const rnd = mulberry32(12345);
  let Q: Float64Array[] = Array.from({ length: m }, () =>
    Float64Array.from({ length: n }, () => rnd() - 0.5),
  );
  const orthonormalise = (cols: Float64Array[]) => {
    for (let c = 0; c < cols.length; c++) {
      for (let p = 0; p < c; p++) {
        let dot = 0;
        for (let i = 0; i < n; i++) dot += cols[c][i] * cols[p][i];
        for (let i = 0; i < n; i++) cols[c][i] -= dot * cols[p][i];
      }
      let nrm = 0;
      for (let i = 0; i < n; i++) nrm += cols[c][i] * cols[c][i];
      nrm = Math.sqrt(nrm) || 1;
      for (let i = 0; i < n; i++) cols[c][i] /= nrm;
    }
  };
  orthonormalise(Q);
  for (let it = 0; it < 80; it++) {
    const Z = Q.map((col) => {
      const out = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        let s = 0;
        const row = i * n;
        for (let j = 0; j < n; j++) s += M[row + j] * col[j];
        out[i] = s;
      }
      return out;
    });
    orthonormalise(Z);
    Q = Z;
  }
  // Rayleigh–Ritz: rank the m basis vectors by their eigenvalue, keep top k.
  const ritz = Q.map((col) => {
    let s = 0;
    for (let i = 0; i < n; i++) {
      let r = 0;
      const row = i * n;
      for (let j = 0; j < n; j++) r += M[row + j] * col[j];
      s += col[i] * r;
    }
    return s;
  });
  const order = ritz.map((v, i) => [v, i] as const).sort((a, b) => b[0] - a[0]).slice(0, k);
  // Row i of the embedding = chosen eigenvectors at i, scaled by 1/sqrt(deg)
  // (what sklearn's spectral_embedding returns before k-means).
  const X: Float64Array[] = Array.from({ length: n }, (_, i) =>
    Float64Array.from(order, ([, c]) => Q[c][i] * dinv[i]),
  );
  return kmeans(X, k, 10, 0);
}

/**
 * How clearly each chunk belongs to its assigned cluster: similarity to its own
 * cluster's centroid minus similarity to the nearest OTHER centroid (can be
 * negative when it sits closer to another speaker). With one cluster there is
 * nothing to confuse it with, so the margin is 1.
 *
 * Calibrated on stitched test files (insight-test-audio/eval/calib.py): with the
 * right speaker count the lowest ~15 % of margins held ~78 % of the wrong labels
 * (AUC 0.91); with an estimated count ~45 % (AUC 0.70), because two voices merged
 * into one cluster look perfectly coherent.
 */
export function clusterMargins(V: Float32Array[], labels: number[]): number[] {
  const ks = [...new Set(labels)];
  if (ks.length < 2) return V.map(() => 1);
  const dim = V[0].length;
  const centroids = new Map<number, Float64Array>();
  for (const k of ks) {
    const c = new Float64Array(dim);
    labels.forEach((l, i) => {
      if (l === k) for (let t = 0; t < dim; t++) c[t] += V[i][t];
    });
    let n = 0;
    for (let t = 0; t < dim; t++) n += c[t] * c[t];
    n = Math.sqrt(n) || 1;
    for (let t = 0; t < dim; t++) c[t] /= n;
    centroids.set(k, c);
  }
  return V.map((v, i) => {
    let own = 0;
    let other = -Infinity;
    for (const [k, c] of centroids) {
      let d = 0;
      for (let t = 0; t < dim; t++) d += v[t] * c[t];
      if (k === labels[i]) own = d;
      else other = Math.max(other, d);
    }
    return own - other;
  });
}
