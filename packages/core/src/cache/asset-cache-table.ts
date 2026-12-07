import { BufferUtils } from '../utils/buffer-utils.js';
import { type AssetHasher, canonicalizeValue, type HashInput, toUint8Array, Xxh64AssetHasher } from './hash.js';

export const ASSET_CACHE_TABLE_VERSION = 1;
export const ASSET_CACHE_KEY_PREFIX = 'gltf-transform-asset-cache/v1';

export type AssetContent = HashInput | null | undefined;

export interface AssetInput {
	/** Stable asset identifier, typically a URI, path, texture ID, or pipeline key. */
	id: string;
	/** Current asset bytes. Strings are encoded as UTF-8. */
	content?: AssetContent;
	/** IDs of assets whose content or processing affects this asset's output. */
	dependencies?: readonly string[];
	/** Serializable processing parameters. The content hash never includes these values directly. */
	parameters?: unknown;
}

export interface AssetCacheCollisionMarker {
	groupSize: number;
	ordinal: number;
	contentHash: string;
}

export interface AssetCacheCycleMarker {
	cycleKey: string;
	path: string[];
}

/**
 * One row in the required asset cache table: asset, content hash, dependency hash,
 * processing parameters, and the resulting cache key.
 */
export interface AssetCacheRow {
	asset: string;
	assetId: string;
	contentHash: string;
	dependencyHash: string;
	parameters: unknown;
	parameterHash: string;
	cacheKey: string;
	dependencies: string[];
	collision?: AssetCacheCollisionMarker;
	cycle?: AssetCacheCycleMarker;
}

export interface DependencyCycle {
	/** Closed directed cycle, with the first node repeated at the end. */
	path: string[];
	/** Unique nodes in the cycle. */
	nodes: string[];
	/** Stable, rotation-normalized cycle identifier. */
	key: string;
}

export interface AssetHashCollision {
	contentHash: string;
	cacheKey: string;
	assetIds: string[];
	resolution: 'disambiguated-cache-key';
}

export interface AssetCacheTableJSON {
	version: number;
	algorithm: string;
	cacheKeyPrefix: string;
	createdAt: number;
	rows: AssetCacheRow[];
	cycles: DependencyCycle[];
	collisions: AssetHashCollision[];
}

export interface BuildAssetCacheTableOptions {
	/** Parameters shared by every asset. Plain-object parameters are merged per asset. */
	parameters?: unknown;
	/** Hasher used for content, parameter, and dependency fingerprints. */
	hasher?: AssetHasher;
	/** Fixed timestamp for reproducible tables. Defaults to `Date.now()`. */
	createdAt?: number;
	/**
	 * `fingerprint` computes a stable digest for cyclic graphs and records the cycle.
	 * `error` throws {@link AssetDependencyCycleError} before a table is returned.
	 */
	cyclePolicy?: 'fingerprint' | 'error';
}

export class AssetCacheError extends Error {
	public readonly code: string;
	public readonly details?: unknown;

	constructor(message: string, code: string, details?: unknown) {
		super(message);
		this.name = 'AssetCacheError';
		this.code = code;
		this.details = details;
	}
}

export class DuplicateAssetError extends AssetCacheError {
	constructor(assetId: string) {
		super(`Duplicate asset ID "${assetId}". Asset IDs must be unique within a cache table.`, 'DUPLICATE_ASSET_ID', {
			assetId,
		});
		this.name = 'DuplicateAssetError';
	}
}

export class AssetDependencyNotFoundError extends AssetCacheError {
	constructor(assetId: string, dependencyId: string) {
		super(`Asset "${assetId}" depends on unknown asset "${dependencyId}".`, 'UNKNOWN_DEPENDENCY', {
			assetId,
			dependencyId,
		});
		this.name = 'AssetDependencyNotFoundError';
	}
}

export class AssetDependencyCycleError extends AssetCacheError {
	public readonly cycles: DependencyCycle[];

	constructor(cycles: DependencyCycle[]) {
		const paths = cycles.map((cycle) => cycle.path.join(' -> ')).join('; ');
		super(`Dependency cycle detected: ${paths}`, 'DEPENDENCY_CYCLE', { cycles });
		this.name = 'AssetDependencyCycleError';
		this.cycles = cycles;
	}
}

interface ResolvedAssetNode {
	id: string;
	bytes: Uint8Array;
	contentHash: string;
	parameterHash: string;
	parameters: unknown;
	dependencies: string[];
}

interface Component {
	index: number;
	members: string[];
}

/**
 * Immutable, pre-processing fingerprint table. Construct it with
 * {@link buildAssetCacheTable} before running processing transforms.
 *
 * @category Caching
 */
export class AssetCacheTable {
	public readonly version = ASSET_CACHE_TABLE_VERSION;
	public readonly rows: readonly AssetCacheRow[];
	public readonly cycles: readonly DependencyCycle[];
	public readonly collisions: readonly AssetHashCollision[];

	private readonly _rowsByAsset = new Map<string, AssetCacheRow>();

	constructor(
		public readonly algorithm: string,
		public readonly createdAt: number,
		rows: AssetCacheRow[],
		cycles: DependencyCycle[],
		collisions: AssetHashCollision[],
		public readonly cacheKeyPrefix: string = ASSET_CACHE_KEY_PREFIX,
	) {
		this.rows = rows;
		this.cycles = cycles;
		this.collisions = collisions;
		for (const row of rows) this._rowsByAsset.set(row.asset, row);
	}

	public get size(): number {
		return this.rows.length;
	}

	public get(assetId: string): AssetCacheRow | undefined {
		return this._rowsByAsset.get(assetId);
	}

	public toJSON(): AssetCacheTableJSON {
		return {
			version: this.version,
			algorithm: this.algorithm,
			cacheKeyPrefix: this.cacheKeyPrefix,
			createdAt: this.createdAt,
			rows: this.rows.map((row) => ({ ...row, dependencies: [...row.dependencies] })),
			cycles: this.cycles.map((cycle) => ({ ...cycle, path: [...cycle.path], nodes: [...cycle.nodes] })),
			collisions: this.collisions.map((collision) => ({ ...collision, assetIds: [...collision.assetIds] })),
		};
	}

	public toCSV(): string {
		const header = ['asset', 'contentHash', 'dependencyHash', 'parameters', 'parameterHash', 'cacheKey'];
		const lines = [header.map(csvEscape).join(',')];
		for (const row of this.rows) {
			lines.push(
				[
					row.asset,
					row.contentHash,
					row.dependencyHash,
					canonicalizeValue(row.parameters),
					row.parameterHash,
					row.cacheKey,
				]
					.map(csvEscape)
					.join(','),
			);
		}
		return lines.join('\n');
	}

	public toMarkdown(): string {
		const lines = [
			'| Asset | Content hash | Dependency hash | Parameters | Cache key |',
			'| --- | --- | --- | --- | --- |',
		];
		for (const row of this.rows) {
			lines.push(
				`| ${markdownCell(row.asset)} | ${row.contentHash} | ${row.dependencyHash} | ${markdownCell(canonicalizeValue(row.parameters))} | ${row.cacheKey} |`,
			);
		}
		if (this.cycles.length) {
			lines.push('', 'Dependency cycles:');
			for (const cycle of this.cycles) lines.push(`- ${cycle.path.join(' → ')}`);
		}
		if (this.collisions.length) {
			lines.push('', 'Hash collisions disambiguated:');
			for (const collision of this.collisions)
				lines.push(`- ${collision.assetIds.join(', ')} → ${collision.cacheKey}`);
		}
		return lines.join('\n');
	}
}

/** Builds the asset → content hash → dependency hash → parameters → cache key table.
 * @category Caching
 */
export function buildAssetCacheTable(
	assets: readonly AssetInput[],
	options: BuildAssetCacheTableOptions = {},
): AssetCacheTable {
	const hasher = options.hasher ?? new Xxh64AssetHasher();
	const createdAt = options.createdAt ?? Date.now();
	const nodes = resolveNodes(assets, options.parameters, hasher);
	const cycles = findCyclesInNodes(nodes);

	if (options.cyclePolicy === 'error' && cycles.length > 0) {
		throw new AssetDependencyCycleError(cycles);
	}

	const dependencyHashes = computeDependencyHashes(nodes, hasher);
	const rows: AssetCacheRow[] = nodes.map((node) => {
		const cycle = cycles.find((item) => item.nodes.includes(node.id));
		const baseCacheKey = createCacheKey(
			hasher.name,
			node.contentHash,
			dependencyHashes.get(node.id)!,
			node.parameterHash,
		);
		return {
			asset: node.id,
			assetId: node.id,
			contentHash: node.contentHash,
			dependencyHash: dependencyHashes.get(node.id)!,
			parameters: node.parameters,
			parameterHash: node.parameterHash,
			cacheKey: baseCacheKey,
			dependencies: [...node.dependencies],
			...(cycle ? { cycle: { cycleKey: cycle.key, path: cycle.path } } : {}),
		};
	});

	const collisions = resolveCacheKeyCollisions(rows, nodes);
	return new AssetCacheTable(hasher.name, createdAt, rows, cycles, collisions);
}

/** Returns all directed dependency cycles using iterative DFS, safe for long chains. */
export function findDependencyCycles(assets: readonly AssetInput[]): DependencyCycle[] {
	return findCyclesInNodes(resolveNodes(assets, undefined, new Xxh64AssetHasher()));
}

export function assertNoDependencyCycles(assets: readonly AssetInput[]): void {
	const cycles = findDependencyCycles(assets);
	if (cycles.length > 0) throw new AssetDependencyCycleError(cycles);
}

function resolveNodes(
	assets: readonly AssetInput[],
	commonParameters: unknown,
	hasher: AssetHasher,
): ResolvedAssetNode[] {
	const nodes: ResolvedAssetNode[] = [];
	const byId = new Map<string, ResolvedAssetNode>();

	for (const asset of assets) {
		if (!asset || typeof asset.id !== 'string' || asset.id.length === 0) {
			throw new AssetCacheError('Every asset requires a non-empty string id.', 'INVALID_ASSET_ID');
		}
		if (byId.has(asset.id)) throw new DuplicateAssetError(asset.id);

		const bytes = toUint8Array(asset.content ?? new Uint8Array(0));
		const parameters = resolveParameters(commonParameters, asset.parameters);
		const dependencies = normalizeDependencies(asset.dependencies ?? []);
		const node: ResolvedAssetNode = {
			id: asset.id,
			bytes,
			contentHash: hasher.hashBytes(bytes),
			parameterHash: hashText(hasher, canonicalizeValue(parameters)),
			parameters,
			dependencies,
		};
		nodes.push(node);
		byId.set(node.id, node);
	}

	for (const node of nodes) {
		for (const dependencyId of node.dependencies) {
			if (!byId.has(dependencyId)) throw new AssetDependencyNotFoundError(node.id, dependencyId);
		}
	}

	return nodes;
}

function resolveParameters(common: unknown, perAsset: unknown): unknown {
	if (perAsset === undefined) return common;
	if (isPlainRecord(common) && isPlainRecord(perAsset)) return { ...common, ...perAsset };
	return perAsset;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return (
		typeof value === 'object' &&
		value !== null &&
		!Array.isArray(value) &&
		Object.getPrototypeOf(value) === Object.prototype
	);
}

function normalizeDependencies(dependencies: readonly string[]): string[] {
	const result: string[] = [];
	const seen = new Set<string>();
	for (const dependency of dependencies) {
		if (typeof dependency !== 'string' || dependency.length === 0) {
			throw new AssetCacheError('Dependency IDs must be non-empty strings.', 'INVALID_DEPENDENCY_ID');
		}
		if (!seen.has(dependency)) {
			seen.add(dependency);
			result.push(dependency);
		}
	}
	return result;
}

function hashText(hasher: AssetHasher, text: string): string {
	return hasher.hashBytes(new TextEncoder().encode(text));
}

function createCacheKey(algorithm: string, contentHash: string, dependencyHash: string, parameterHash: string): string {
	return `${ASSET_CACHE_KEY_PREFIX}:${algorithm}:${contentHash}:${dependencyHash}:${parameterHash}`;
}

function findCyclesInNodes(nodes: readonly ResolvedAssetNode[]): DependencyCycle[] {
	const adjacency = new Map<string, string[]>();
	for (const node of nodes)
		adjacency.set(
			node.id,
			node.dependencies.filter((id) => nodes.some((item) => item.id === id)),
		);

	const state = new Map<string, 0 | 1 | 2>();
	for (const node of nodes) state.set(node.id, 0);

	const cycles: DependencyCycle[] = [];
	const seenKeys = new Set<string>();

	for (const start of nodes.map((node) => node.id)) {
		if (state.get(start) !== 0) continue;

		const path: string[] = [];
		const stack: Array<{ id: string; nextIndex: number }> = [{ id: start, nextIndex: 0 }];
		state.set(start, 1);
		path.push(start);

		while (stack.length > 0) {
			const frame = stack[stack.length - 1]!;
			const neighbors = adjacency.get(frame.id) ?? [];

			if (frame.nextIndex < neighbors.length) {
				const nextId = neighbors[frame.nextIndex++]!;
				const nextState = state.get(nextId) ?? 0;
				if (nextState === 0) {
					state.set(nextId, 1);
					path.push(nextId);
					stack.push({ id: nextId, nextIndex: 0 });
				} else if (nextState === 1) {
					const startIndex = path.indexOf(nextId);
					const cycleNodes = path.slice(startIndex);
					const cycle = normalizeCycle(cycleNodes, nextId);
					if (!seenKeys.has(cycle.key)) {
						seenKeys.add(cycle.key);
						cycles.push(cycle);
					}
				}
			} else {
				state.set(frame.id, 2);
				path.pop();
				stack.pop();
			}
		}
	}

	return cycles;
}

function normalizeCycle(nodes: string[], closingId: string): DependencyCycle {
	const cycleNodes = nodes[nodes.length - 1] === closingId ? nodes.slice(0, -1) : [...nodes];
	const minimumIndex = cycleNodes.indexOf([...cycleNodes].sort()[0]!);
	const rotated = [...cycleNodes.slice(minimumIndex), ...cycleNodes.slice(0, minimumIndex)];
	const path = [...rotated, rotated[0]!];
	return { path, nodes: rotated, key: rotated.join('->') };
}

function computeDependencyHashes(nodes: ResolvedAssetNode[], hasher: AssetHasher): Map<string, string> {
	const byId = new Map(nodes.map((node) => [node.id, node]));
	const components = findComponents(nodes);
	const componentOf = new Map<string, number>();
	components.forEach((component, index) => component.members.forEach((id) => componentOf.set(id, index)));

	const outgoing = new Map<number, Set<number>>();
	const incoming = new Map<number, Set<number>>();
	for (const component of components) {
		outgoing.set(component.index, new Set());
		incoming.set(component.index, new Set());
	}

	for (const node of nodes) {
		const sourceComponent = componentOf.get(node.id)!;
		for (const dependencyId of node.dependencies) {
			const targetComponent = componentOf.get(dependencyId)!;
			if (sourceComponent !== targetComponent) {
				outgoing.get(sourceComponent)!.add(targetComponent);
				incoming.get(targetComponent)!.add(sourceComponent);
			}
		}
	}

	const queue = components
		.filter((component) => outgoing.get(component.index)!.size === 0)
		.map((component) => component.index);
	const processingOrder: number[] = [];
	while (queue.length > 0) {
		const componentIndex = queue.shift()!;
		processingOrder.push(componentIndex);
		for (const dependentComponent of incoming.get(componentIndex) ?? []) {
			const dependencies = outgoing.get(dependentComponent)!;
			dependencies.delete(componentIndex);
			if (dependencies.size === 0) queue.push(dependentComponent);
		}
	}

	const dependencyHashes = new Map<string, string>();
	for (const componentIndex of processingOrder) {
		const component = components[componentIndex]!;
		const cyclic =
			component.members.length > 1 || component.members.some((id) => byId.get(id)!.dependencies.includes(id));

		if (!cyclic) {
			const node = byId.get(component.members[0]!)!;
			dependencyHashes.set(node.id, hashDependencyEdges(node, dependencyHashes, byId, hasher));
			continue;
		}

		const canonical = serializeCyclicComponent(component, byId, dependencyHashes);
		const digest = hashText(hasher, `cycle-scc-v1:${canonical}`);
		for (const id of component.members) dependencyHashes.set(id, digest);
	}

	for (const node of nodes) {
		if (!dependencyHashes.has(node.id)) {
			dependencyHashes.set(node.id, hashDependencyEdges(node, dependencyHashes, byId, hasher));
		}
	}

	return dependencyHashes;
}

function findComponents(nodes: ResolvedAssetNode[]): Component[] {
	const byId = new Map(nodes.map((node) => [node.id, node]));
	const visited = new Set<string>();
	const finishOrder: string[] = [];

	for (const node of nodes) {
		if (visited.has(node.id)) continue;
		visited.add(node.id);
		const stack: Array<{ id: string; nextIndex: number }> = [{ id: node.id, nextIndex: 0 }];
		while (stack.length > 0) {
			const frame = stack[stack.length - 1]!;
			const current = byId.get(frame.id)!;
			if (frame.nextIndex < current.dependencies.length) {
				const nextId = current.dependencies[frame.nextIndex++]!;
				if (!visited.has(nextId)) {
					visited.add(nextId);
					stack.push({ id: nextId, nextIndex: 0 });
				}
			} else {
				finishOrder.push(frame.id);
				stack.pop();
			}
		}
	}

	const reverse = new Map<string, string[]>();
	for (const node of nodes) reverse.set(node.id, []);
	for (const node of nodes) {
		for (const dependencyId of node.dependencies) reverse.get(dependencyId)!.push(node.id);
	}

	const components: Component[] = [];
	const assigned = new Set<string>();
	for (let orderIndex = finishOrder.length - 1; orderIndex >= 0; orderIndex -= 1) {
		const startId = finishOrder[orderIndex]!;
		if (assigned.has(startId)) continue;
		const index = components.length;
		const members: string[] = [];
		const stack = [startId];
		assigned.add(startId);
		while (stack.length > 0) {
			const id = stack.pop()!;
			members.push(id);
			for (const predecessor of reverse.get(id) ?? []) {
				if (!assigned.has(predecessor)) {
					assigned.add(predecessor);
					stack.push(predecessor);
				}
			}
		}
		components.push({ index, members });
	}

	return components;
}

function hashDependencyEdges(
	node: ResolvedAssetNode,
	dependencyHashes: Map<string, string>,
	byId: Map<string, ResolvedAssetNode>,
	hasher: AssetHasher,
): string {
	const edgeParts = node.dependencies.map((dependencyId) => {
		const dependency = byId.get(dependencyId)!;
		const dependencyHash = dependencyHashes.get(dependencyId) ?? '';
		const fingerprint = `${dependency.contentHash}|${dependency.parameterHash}|${dependencyHash}`;
		return `${dependencyId.length}:${dependencyId}=${fingerprint}`;
	});
	return hashText(hasher, `dependencies-v1:${node.dependencies.length}:${edgeParts.join(';')}`);
}

function serializeCyclicComponent(
	component: Component,
	byId: Map<string, ResolvedAssetNode>,
	dependencyHashes: Map<string, string>,
): string {
	const memberSet = new Set(component.members);
	const parts: string[] = [`scc:${[...component.members].sort().join(',')}`];
	for (const id of [...component.members].sort()) {
		const node = byId.get(id)!;
		parts.push(`node:${id}:content=${node.contentHash}:parameters=${node.parameterHash}`);
		for (const dependencyId of node.dependencies) {
			if (memberSet.has(dependencyId)) {
				const dependency = byId.get(dependencyId)!;
				parts.push(
					`internal-edge:${id}->${dependencyId}:${dependency.contentHash}|${dependency.parameterHash}`,
				);
			} else {
				const dependency = byId.get(dependencyId)!;
				parts.push(
					`external-edge:${id}->${dependencyId}:${dependency.contentHash}|${dependency.parameterHash}|${dependencyHashes.get(dependencyId) ?? ''}`,
				);
			}
		}
	}
	return parts.join('\n');
}

function resolveCacheKeyCollisions(rows: AssetCacheRow[], nodes: ResolvedAssetNode[]): AssetHashCollision[] {
	const byId = new Map(nodes.map((node) => [node.id, node]));
	const keyGroups = new Map<string, AssetCacheRow[]>();
	for (const row of rows) {
		const group = keyGroups.get(row.cacheKey) ?? [];
		group.push(row);
		keyGroups.set(row.cacheKey, group);
	}

	const collisions: AssetHashCollision[] = [];
	for (const [cacheKey, group] of keyGroups) {
		if (group.length < 2) continue;
		const clusters: AssetCacheRow[][] = [];
		for (const row of group) {
			const node = byId.get(row.asset)!;
			const cluster = clusters.find((candidate) =>
				isSameFingerprintIdentity(node, byId.get(candidate[0]!.asset)!),
			);
			if (cluster) cluster.push(row);
			else clusters.push([row]);
		}
		if (clusters.length === 1) continue;

		const sortedRows = [...group].sort((a, b) => a.asset.localeCompare(b.asset));
		const assetIds = sortedRows.map((row) => row.asset);
		collisions.push({
			contentHash: group[0]!.contentHash,
			cacheKey,
			assetIds,
			resolution: 'disambiguated-cache-key',
		});
		sortedRows.forEach((row, ordinal) => {
			row.cacheKey = `${cacheKey}#collision-${ordinal}`;
			row.collision = { groupSize: group.length, ordinal, contentHash: row.contentHash };
		});
	}

	return collisions;
}

function isSameFingerprintIdentity(a: ResolvedAssetNode, b: ResolvedAssetNode): boolean {
	return (
		BufferUtils.equals(a.bytes, b.bytes) &&
		canonicalizeValue(a.parameters) === canonicalizeValue(b.parameters) &&
		a.dependencies.length === b.dependencies.length &&
		a.dependencies.every((dependencyId, index) => dependencyId === b.dependencies[index])
	);
}

function csvEscape(value: unknown): string {
	const text = typeof value === 'string' ? value : canonicalizeValue(value);
	if (/[",\n\r]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
	return text;
}

function markdownCell(value: string): string {
	return value.replace(/\|/g, '\\|').replace(/\n/g, ' ');
}
