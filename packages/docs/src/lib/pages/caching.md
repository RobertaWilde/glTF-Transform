---
title: Asset Caching | glTF Transform
snippet: Content-addressed cache keys for glTF assets, dependency graphs, and processing parameters, with explicit invalidation reasons and collision/cycle handling.
---

# Asset Caching

The core package provides a table-driven asset cache fingerprint API. It is designed for expensive processing steps such as texture compression, optimization, or batch conversion: build a fingerprint table before processing, reuse results only when the asset, its dependencies, and its parameters are unchanged, and print why each asset was recomputed.

The required table has one row per asset:

| Column | Meaning |
| --- | --- |
| `asset` / `assetId` | Stable asset identifier, usually a URI, path, texture ID, or pipeline key. |
| `contentHash` | Hash of the asset's current bytes. Processing parameters are not included. |
| `dependencyHash` | Deterministic fingerprint of the asset's transitive dependency graph, including dependency content and parameter hashes. |
| `parameters` | Resolved processing parameters stored on the row. |
| `parameterHash` | Stable canonical hash of the parameters, with object keys sorted. |
| `cacheKey` | Collision-safe key combining the hasher name, content hash, dependency hash, and parameter hash. |

## Basic usage

```typescript
import { readFile } from 'node:fs/promises';
import {
	AssetCache,
	buildAssetCacheTable,
	formatAssetCacheReport,
	runAssetCacheTable,
} from '@gltf-transform/core';

const textureBytes = await readFile('assets/color.png');
const sceneBytes = await readFile('assets/scene.gltf');
const parameters = { targetFormat: 'webp', quality: 80 };

// Compute every fingerprint before any processing starts.
const table = buildAssetCacheTable(
	[
		{ id: 'assets/color.png', content: textureBytes },
		{
			id: 'assets/scene.gltf',
			content: sceneBytes,
			dependencies: ['assets/color.png'],
		},
	],
	{ parameters },
);

const cache = new AssetCache<{ outputBytes: Uint8Array }>();

const result = await runAssetCacheTable(table, {
	cache,
	process: async (row) => {
		// Replace this with the expensive operation for the row.
		return { outputBytes: await processAsset(row) };
	},
	onDecision: (decision) => {
		console.log(formatAssetCacheReport(decision));
	},
});

console.log(table.toMarkdown());
console.log(table.toCSV());
```

On the first run, reports use `miss`. On a second run with unchanged bytes, dependencies, and parameters, reports use `hit` and the processing function is not called.

## glTF Documents and textures

Use `createGltfAssetCacheTable()` to derive rows from a loaded `Document`. Texture image bytes are included as dependency assets, so editing a texture changes the texture's `contentHash` and the containing glTF row's `dependencyHash`.

```typescript
import { NodeIO, createGltfAssetCacheTable } from '@gltf-transform/core';
import { readFile } from 'node:fs/promises';

const io = new NodeIO();
const document = await io.read('scene.glb');
const documentBytes = await readFile('scene.glb');

const table = createGltfAssetCacheTable(document, {
	documentContent: documentBytes,
	includeTextures: true,
	includeAccessors: false,
	parameters: { textureQuality: 72 },
});

for (const row of table.rows) {
	console.log(row.asset, row.cacheKey);
}
```

Set `includeAccessors: true` when vertex/index data should participate as dependency content.

## Invalidation reasons

Each decision contains a stable reason code and a human-readable message:

- `hit`: a matching cache entry exists for the final cache key.
- `miss`: no cache entry exists.
- `content-changed`: the asset's own bytes changed.
- `dependency-changed`: one or more dependency fingerprints changed.
- `parameters-changed`: the canonical processing-parameter hash changed.
- `hash-collision`: a forced or accidental hash collision was resolved with a disambiguated key.
- `dependency-cycle`: a cyclic dependency graph was detected and given a deterministic cyclic fingerprint.
- `manual-invalidation`: an entry was removed through `AssetCache.invalidateAsset()`.

`formatAssetCacheEvaluation(evaluation)` returns one readable report per asset. The same reports are available from `runAssetCacheTable()` as `result.reports`.

## Boundary behavior

### Hash collisions

The default hasher is a fast synchronous 64-bit xxHash implementation, which is suitable for cache keys and the 10,000-asset performance gate. When multiple rows share a cache-key group, the table compares exact bytes, canonical parameters, and dependency order. Semantically identical assets may share a key; distinct identities receive stable `#collision-N` key suffixes and a `table.collisions` record. A custom `AssetHasher` can be supplied through `buildAssetCacheTable(assets, { hasher })`.

### Dependency cycles

Dependency graphs are traversed iteratively, so long chains do not risk JavaScript call-stack overflow. Cyclic SCCs receive a stable digest based on their sorted nodes, local fingerprints, internal edges, and already-resolved external dependencies. Cycles are reported in `table.cycles` and as `DEPENDENCY_CYCLE` warnings. Pass `cyclePolicy: 'error'` to throw `AssetDependencyCycleError` with the detected cycle paths instead.

### Parameters and content hashes

`contentHash` hashes only asset bytes. Processing options are canonicalized with sorted object keys and hashed separately as `parameterHash`; the final `cacheKey` combines both. Changing `{ quality: 80 }` to `{ quality: 90 }` leaves `contentHash` unchanged but changes `parameterHash` and `cacheKey`, producing `parameters-changed`. Key order does not affect the parameter hash.

### In-place mutation

Uint8Array and typed-array views are read when the table is built. If the same buffer is mutated after a table or cache row was created, rebuild the table from the current asset inputs before the next processing run. `AssetCache.evaluate(newTable)` compares the new fingerprints with the previous asset key and reports `content-changed`; the old entry remains available until the replacement result is written.

### Performance

The core test suite includes a 10,000-asset gate: 10,000 128-byte assets with per-asset parameters must build the complete table in under 2,000 ms. In the reference container the measured time is around 100–160 ms.

## Persistent caches

`AssetCache` is an in-memory result store. `AssetCacheTable.toJSON()` provides a serializable fingerprint table, and each row's `cacheKey` can be used as the key for an external file, database, or build-cache store. Store the processed value together with the row fingerprint; on the next run, rebuild the table first and use the reports to decide whether the external entry can be reused.
