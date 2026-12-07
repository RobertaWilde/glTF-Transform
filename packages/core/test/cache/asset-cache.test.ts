import { deepStrictEqual, match, notEqual, ok, strictEqual, throws } from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, test } from 'node:test';
import {
	AssetCache,
	AssetCacheReason,
	AssetDependencyCycleError,
	type AssetInput,
	buildAssetCacheTable,
	canonicalizeValue,
	createGltfAssetCacheTable,
	Document,
	findDependencyCycles,
	formatAssetCacheEvaluation,
	hashBytes,
	runAssetCacheTable,
} from '@gltf-transform/core';

const constantCollisionHasher = {
	name: 'forced-collision',
	hashBytes: (): string => '0123456789abcdef',
};

describe('core::AssetCache', () => {
	test('builds asset-content-dependency-parameters-cache-key table before processing', () => {
		const parameters = { quality: 80, output: { format: 'png', lossless: false } };
		const content = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
		const assets: AssetInput[] = [
			{ id: 'texture.png', content, parameters },
			{ id: 'scene.gltf', dependencies: ['texture.png'], parameters: { quality: 80 } },
		];

		const table = buildAssetCacheTable(assets, { createdAt: 1700000000000 });
		const textureRow = table.get('texture.png')!;
		const sceneRow = table.get('scene.gltf')!;

		strictEqual(table.version, 1);
		strictEqual(table.size, 2);
		match(textureRow.contentHash, /^[0-9a-f]{16}$/);
		match(textureRow.dependencyHash, /^[0-9a-f]{16}$/);
		strictEqual(textureRow.parameterHash, hashBytes(new TextEncoder().encode(canonicalizeValue(parameters))));
		strictEqual(
			textureRow.cacheKey,
			`gltf-transform-asset-cache/v1:xxh64-v1:${textureRow.contentHash}:${textureRow.dependencyHash}:${textureRow.parameterHash}`,
		);
		deepStrictEqual(textureRow.parameters, parameters);
		deepStrictEqual(sceneRow.dependencies, ['texture.png']);

		const rebuild = buildAssetCacheTable(assets, { createdAt: 1700000000001 });
		deepStrictEqual(
			rebuild.rows.map((row) => row.cacheKey),
			table.rows.map((row) => row.cacheKey),
		);

		const csv = table.toCSV();
		ok(csv.startsWith('asset,contentHash,dependencyHash,parameters,parameterHash,cacheKey'));
		ok(csv.includes('texture.png'));
		ok(csv.includes('scene.gltf'));

		const markdown = table.toMarkdown();
		ok(markdown.includes('| Asset | Content hash | Dependency hash | Parameters | Cache key |'));
		ok(markdown.includes('texture.png'));

		const json = table.toJSON();
		strictEqual(json.rows[0]?.asset, 'texture.png');
		strictEqual(json.algorithm, 'xxh64-v1');
	});

	test('uses standard xxh64 known-answer vectors across tail paths', () => {
		const vectors: ReadonlyArray<readonly [string, string]> = [
			['', 'ef46db3751d8e999'],
			['a', 'd24ec4f1a98c6e5b'],
			['abc', '44bc2cf5ad770999'],
			['Hello World', '6334d20719245bc2'],
			['The quick brown fox jumps over the lazy dog', '0b242d361fda71bc'],
		];

		for (const [input, expected] of vectors) {
			strictEqual(hashBytes(new TextEncoder().encode(input)), expected);
		}
	});

	test('keeps content hash independent from processing parameters but changes cache key', () => {
		const content = new Uint8Array([1, 2, 3, 4]);
		const highQuality = buildAssetCacheTable([{ id: 'texture.png', content, parameters: { quality: 80 } }]);
		const lowQuality = buildAssetCacheTable([{ id: 'texture.png', content, parameters: { quality: 90 } }]);
		const reorderedA = buildAssetCacheTable([{ id: 'texture.png', content, parameters: { b: 2, a: 1 } }]);
		const reorderedB = buildAssetCacheTable([{ id: 'texture.png', content, parameters: { a: 1, b: 2 } }]);

		strictEqual(highQuality.rows[0]!.contentHash, lowQuality.rows[0]!.contentHash);
		strictEqual(highQuality.rows[0]!.dependencyHash, lowQuality.rows[0]!.dependencyHash);
		notEqual(highQuality.rows[0]!.parameterHash, lowQuality.rows[0]!.parameterHash);
		notEqual(highQuality.rows[0]!.cacheKey, lowQuality.rows[0]!.cacheKey);
		strictEqual(reorderedA.rows[0]!.parameterHash, reorderedB.rows[0]!.parameterHash);
		strictEqual(reorderedA.rows[0]!.cacheKey, reorderedB.rows[0]!.cacheKey);
	});

	test('reuses unchanged entries and reports content, dependency, and parameter invalidation', async () => {
		const textureBytes = Uint8Array.from([137, 80, 78, 71, 10, 20, 30]);
		const assets: AssetInput[] = [
			{ id: 'texture.png', content: textureBytes, parameters: { quality: 80 } },
			{ id: 'model.gltf', dependencies: ['texture.png'], parameters: { quality: 80 } },
		];
		const cache = new AssetCache<string>();
		let processCalls = 0;
		const process = async (row: { asset: string }): Promise<string> => {
			processCalls += 1;
			return `processed:${row.asset}`;
		};

		const table1 = buildAssetCacheTable(assets, { createdAt: 1 });
		const run1 = await runAssetCacheTable(table1, { cache, process });
		deepStrictEqual(
			run1.reports.map((report) => report.reason),
			[AssetCacheReason.Miss, AssetCacheReason.Miss],
		);
		strictEqual(processCalls, 2);

		const table2 = buildAssetCacheTable(assets, { createdAt: 2 });
		const run2 = await runAssetCacheTable(table2, { cache, process });
		strictEqual(processCalls, 2);
		deepStrictEqual(
			run2.reports.map((report) => report.reason),
			[AssetCacheReason.Hit, AssetCacheReason.Hit],
		);

		textureBytes[4] = textureBytes[4]! ^ 0xff;
		const table3 = buildAssetCacheTable(assets, { createdAt: 3 });
		const evaluation3 = cache.evaluate(table3);
		const textureReport = evaluation3.reports[0]!;
		const modelReport = evaluation3.reports[1]!;

		strictEqual(textureReport.reason, AssetCacheReason.ContentChanged);
		deepStrictEqual(textureReport.changedFields, ['contentHash']);
		ok(textureReport.message.includes('Content hash changed'));
		strictEqual(modelReport.reason, AssetCacheReason.DependencyChanged);
		deepStrictEqual(modelReport.changedFields, ['dependencyHash']);
		ok(modelReport.message.includes('Dependency hash changed'));

		const run3 = await runAssetCacheTable(table3, { cache, process });
		strictEqual(processCalls, 4);
		strictEqual(run3.values.get('texture.png'), 'processed:texture.png');
		strictEqual(run3.values.get('model.gltf'), 'processed:model.gltf');

		const run4 = await runAssetCacheTable(table3, { cache, process });
		strictEqual(processCalls, 4);
		deepStrictEqual(
			run4.reports.map((report) => report.reason),
			[AssetCacheReason.Hit, AssetCacheReason.Hit],
		);

		const parameterTable = buildAssetCacheTable(
			[{ id: 'texture.png', content: textureBytes, parameters: { quality: 90 } }],
			{ createdAt: 4 },
		);
		const parameterEvaluation = cache.evaluate(parameterTable);
		strictEqual(parameterEvaluation.reports[0]!.reason, AssetCacheReason.ParametersChanged);
		deepStrictEqual(parameterEvaluation.reports[0]!.changedFields, ['parameterHash']);
		const formatted = formatAssetCacheEvaluation(parameterEvaluation).join('\n');
		ok(formatted.includes('reason=parameters-changed'));
		ok(formatted.includes('changed=parameterHash'));
	});

	test('detects in-place byte mutation when the table is recomputed', () => {
		const mutableContent = new Uint8Array([1, 2, 3]);
		const before = buildAssetCacheTable([{ id: 'mutable-asset', content: mutableContent }]);
		const beforeHash = before.rows[0]!.contentHash;
		const cache = new AssetCache<string>();
		cache.set(before.rows[0]!, 'old-result');

		mutableContent[0] = 9;
		const after = buildAssetCacheTable([{ id: 'mutable-asset', content: mutableContent }]);
		const evaluation = cache.evaluate(after);

		notEqual(before.rows[0]!.contentHash, after.rows[0]!.contentHash);
		notEqual(beforeHash, after.rows[0]!.contentHash);
		strictEqual(evaluation.reports[0]!.reason, AssetCacheReason.ContentChanged);
		strictEqual(evaluation.decisions[0]!.entry, undefined);
		strictEqual(cache.getByAsset('mutable-asset')?.value, 'old-result');
	});

	test('resolves forced hash collisions with exact identity and collision-safe keys', async () => {
		const table = buildAssetCacheTable(
			[
				{ id: 'asset-a', content: new Uint8Array([1]), parameters: { value: 1 } },
				{ id: 'asset-b', content: new Uint8Array([2]), parameters: { value: 2 } },
			],
			{ hasher: constantCollisionHasher },
		);

		strictEqual(table.collisions.length, 1);
		deepStrictEqual(table.collisions[0]!.assetIds, ['asset-a', 'asset-b']);
		notEqual(table.rows[0]!.cacheKey, table.rows[1]!.cacheKey);
		ok(table.rows[0]!.cacheKey.endsWith('#collision-0'));
		ok(table.rows[1]!.cacheKey.endsWith('#collision-1'));
		strictEqual(table.rows[0]!.collision?.groupSize, 2);

		const cache = new AssetCache<string>();
		let processCalls = 0;
		const run = await runAssetCacheTable(table, {
			cache,
			process: async (row) => {
				processCalls += 1;
				return `value:${row.asset}`;
			},
		});
		strictEqual(processCalls, 2);
		strictEqual(run.values.get('asset-a'), 'value:asset-a');
		strictEqual(run.values.get('asset-b'), 'value:asset-b');
		strictEqual(cache.getByAsset('asset-a')?.value, 'value:asset-a');
		strictEqual(cache.getByAsset('asset-b')?.value, 'value:asset-b');

		const secondTable = buildAssetCacheTable(
			[
				{ id: 'asset-a', content: new Uint8Array([1]), parameters: { value: 1 } },
				{ id: 'asset-b', content: new Uint8Array([2]), parameters: { value: 2 } },
			],
			{ hasher: constantCollisionHasher },
		);
		const secondRun = await runAssetCacheTable(secondTable, {
			cache,
			process: () => {
				throw new Error('collision-disambiguated entries should be reused');
			},
		});
		strictEqual(secondRun.evaluation.cacheHits, 2);

		const duplicateContentTable = buildAssetCacheTable(
			[
				{ id: 'same-a', content: new Uint8Array([7]) },
				{ id: 'same-b', content: new Uint8Array([7]) },
			],
			{ hasher: constantCollisionHasher },
		);
		strictEqual(duplicateContentTable.collisions.length, 0);
		strictEqual(duplicateContentTable.rows[0]!.cacheKey, duplicateContentTable.rows[1]!.cacheKey);
	});

	test('handles dependency cycles deterministically and supports fail-fast detection', () => {
		const assets: AssetInput[] = [
			{ id: 'a', dependencies: ['b'] },
			{ id: 'b', dependencies: ['c'] },
			{ id: 'c', dependencies: ['a'] },
		];

		const cycles = findDependencyCycles(assets);
		strictEqual(cycles.length, 1);
		deepStrictEqual(cycles[0]!.nodes, ['a', 'b', 'c']);
		deepStrictEqual(cycles[0]!.path, ['a', 'b', 'c', 'a']);

		const table1 = buildAssetCacheTable(assets);
		const table2 = buildAssetCacheTable(assets);
		strictEqual(table1.cycles.length, 1);
		deepStrictEqual(
			table1.rows.map((row) => row.dependencyHash),
			table2.rows.map((row) => row.dependencyHash),
		);
		ok(table1.rows.every((row) => row.cycle?.cycleKey === cycles[0]!.key));

		const evaluation = new AssetCache().evaluate(table1);
		ok(
			evaluation.reports.every((report) =>
				report.warnings.some((warning) => warning.code === 'DEPENDENCY_CYCLE'),
			),
		);
		ok(formatAssetCacheEvaluation(evaluation).some((line) => line.includes('DEPENDENCY_CYCLE')));

		throws(() => buildAssetCacheTable(assets, { cyclePolicy: 'error' }), AssetDependencyCycleError);
		try {
			buildAssetCacheTable(assets, { cyclePolicy: 'error' });
			throw new Error('Expected dependency cycle error');
		} catch (error) {
			ok(error instanceof AssetDependencyCycleError);
			strictEqual(error.cycles.length, 1);
		}
	});

	test('computes a long dependency chain iteratively without recursion failure', () => {
		const assets: AssetInput[] = Array.from({ length: 5000 }, (_, index) => ({
			id: `node-${index}`,
			dependencies: index === 0 ? [] : [`node-${index - 1}`],
		}));

		const table = buildAssetCacheTable(assets);
		strictEqual(table.size, 5000);
		strictEqual(table.cycles.length, 0);
		strictEqual(new Set(table.rows.map((row) => row.cacheKey)).size, 5000);
		notEqual(table.rows[0]!.dependencyHash, table.rows[4999]!.dependencyHash);
	});

	test('hashes 10,000 assets in under 2 seconds', () => {
		hashBytes(new Uint8Array(128));
		const assets: AssetInput[] = Array.from({ length: 10000 }, (_, index) => ({
			id: `asset-${index}`,
			content: Uint8Array.from({ length: 128 }, (_, byte) => (index * 31 + byte * 17) & 0xff),
			parameters: { index, quality: 80, variant: index % 7 },
		}));

		const startedAt = performance.now();
		const table = buildAssetCacheTable(assets);
		const elapsedMs = performance.now() - startedAt;

		console.log(`[asset-cache] 10,000 assets fingerprint table: ${elapsedMs.toFixed(2)}ms`);
		strictEqual(table.size, 10000);
		strictEqual(new Set(table.rows.map((row) => row.cacheKey)).size, 10000);
		ok(elapsedMs < 2000, `10,000 assets took ${elapsedMs.toFixed(2)}ms; performance limit is 2000ms`);
	});

	test('invalidates a glTF document when its texture bytes are edited in place', async () => {
		const imagePath = resolve(import.meta.dirname, '..', 'in', 'test.jpg');
		const imageBytes = new Uint8Array(readFileSync(imagePath));
		const document = new Document();
		const textureAssetId = 'texture:0:test.jpg';
		document.createTexture('base-color').setImage(imageBytes).setMimeType('image/jpeg').setURI('test.jpg');

		const parameters = { transform: 'texture-compress', quality: 72 };
		const table1 = createGltfAssetCacheTable(document, { parameters });
		const textureRow1 = table1.get(textureAssetId)!;
		const rootRow1 = table1.get('gltf-document')!;
		ok(textureRow1.contentHash);
		deepStrictEqual(rootRow1.dependencies, [textureAssetId]);

		const cache = new AssetCache<{ asset: string }>();
		let processCalls = 0;
		const process = async (row: { asset: string }): Promise<{ asset: string }> => {
			processCalls += 1;
			return { asset: row.asset };
		};
		const run1 = await runAssetCacheTable(table1, { cache, process });
		strictEqual(processCalls, 2);
		strictEqual(run1.values.get(textureAssetId)?.asset, textureAssetId);

		imageBytes[120] = imageBytes[120]! ^ 0xff;
		const table2 = createGltfAssetCacheTable(document, { parameters });
		const evaluation2 = cache.evaluate(table2);
		const textureReport = evaluation2.reports.find((report) => report.asset === textureAssetId)!;
		const rootReport = evaluation2.reports.find((report) => report.asset === 'gltf-document')!;

		strictEqual(textureReport.reason, AssetCacheReason.ContentChanged);
		deepStrictEqual(textureReport.changedFields, ['contentHash']);
		strictEqual(rootReport.reason, AssetCacheReason.DependencyChanged);
		deepStrictEqual(rootReport.changedFields, ['dependencyHash']);

		const run2 = await runAssetCacheTable(table2, { cache, process });
		strictEqual(processCalls, 4);
		ok(formatAssetCacheEvaluation(evaluation2).join('\n').includes('content-changed'));
		ok(formatAssetCacheEvaluation(evaluation2).join('\n').includes('dependency-changed'));
		strictEqual(run2.values.get('gltf-document')?.asset, 'gltf-document');

		const table3 = createGltfAssetCacheTable(document, {
			parameters: { ...parameters, quality: 73 },
		});
		const evaluation3 = cache.evaluate(table3);
		const textureParameterReport = evaluation3.reports.find((report) => report.asset === textureAssetId)!;
		strictEqual(textureParameterReport.reason, AssetCacheReason.ParametersChanged);
		deepStrictEqual(textureParameterReport.changedFields, ['parameterHash']);
	});
});
