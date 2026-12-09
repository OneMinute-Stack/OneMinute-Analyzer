import { Clustering, LeidenAlgorithm, Network } from "networkanalysis-ts";
import { createRequire } from "node:module";
const Random = createRequire(import.meta.url)("java-random") as new(seed: number) => {
  nextInt(bound: number): number; nextDouble(): number;
};

/** Pinned native-TypeScript Leiden backend; fixed seed and stable weighted inputs. */
export function leidenPartition(links: Map<number, number>[], degrees: number[], maxPasses: number, resolution: number) {
  const from: number[] = [], to: number[] = [], weights: number[] = [];
  links.forEach((neighbors, a) => {
    for (const [b, weight] of [...neighbors].sort((x, y) => x[0] - y[0])) if (a <= b) {
      from.push(a); to.push(b); weights.push(weight);
    }
  });
  const totalDegree = degrees.reduce((a, b) => a + b, 0);
  if (!totalDegree) return { labels: links.map((_, i) => i), passes: 0, truncated: false };
  const network = new Network({ nNodes: links.length, nodeWeights: degrees,
    edges: [from, to], edgeWeights: weights, sortedEdges: false, checkIntegrity: true });
  const clustering = new Clustering({ nNodes: links.length });
  const algorithm = new LeidenAlgorithm();
  // Weighted CPM with node weight=degree and gamma/(2m) is modularity optimization.
  algorithm.initializeBasedOnResolutionAndNIterationsAndRandomnessAndRandom(resolution / totalDegree, 1, 0.01, new Random(42));
  let passes = 0, changed = true;
  while (passes < maxPasses && changed) { changed = algorithm.improveClustering(network, clustering); passes++; }
  return { labels: clustering.getClusters(), passes, truncated: changed };
}
