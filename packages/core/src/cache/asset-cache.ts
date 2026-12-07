import type { AssetCacheRow, AssetCacheTable } from './asset-cache-table.js';

/** Cache decision and invalidation reason codes.
 * @category Caching
 */
export enum AssetCacheReason {
	Hit = 'hit',
	Miss = 'miss',
	ContentChanged = 'content-changed',
	DependencyChanged = 'dependency-changed',
	ParametersChanged = 'parameters-changed',
	HashCollision = 'hash-collision',
	DependencyCycle = 'dependency-cycle',
	ManualInvalidation = 'manual-invalidation',
}

export type AssetCacheFingerprintField = 'contentHash' | 'dependencyHash' | 'parameterHash';

export interface AssetCacheWarning {
	code: 'HASH_COLLISION' | 'DEPENDENCY_CYCLE';
	message: string;
	details?: Record<string, unknown>;
}

export interface AssetCacheReport {
	asset: string;
	reason: AssetCacheReason;
	cacheKey: string;
	previousCacheKey?: string;
	changedFields: AssetCacheFingerprintField[];
	warnings: AssetCacheWarning[];
	message: string;
}

export interface AssetCacheEntry<T = unknown> {
	cacheKey: string;
	assetId: string;
	row: AssetCacheRow;
	value: T;
	storedAt: number;
}

export interface AssetCacheDecision<T = unknown> extends AssetCacheReport {
	row: AssetCacheRow;
	hit: boolean;
	entry?: AssetCacheEntry<T>;
}

export interface AssetCacheEvaluation<T = unknown> {
	table: AssetCacheTable;
	decisions: AssetCacheDecision<T>[];
	reports: AssetCacheReport[];
	cacheHits: number;
	cacheMisses: number;
	invalidated: number;
}

export interface RunAssetCacheTableOptions<T> {
	cache?: AssetCache<T>;
	process: (row: AssetCacheRow) => T | Promise<T>;
	onDecision?: (decision: AssetCacheDecision<T>) => void;
}

export interface AssetCacheRunResult<T> {
	table: AssetCacheTable;
	cache: AssetCache<T>;
	evaluation: AssetCacheEvaluation<T>;
	values: Map<string, T>;
	reports: AssetCacheReport[];
}

/**
 * In-memory asset result cache backed by the pre-processing fingerprint table.
 *
 * The cache maps final collision-safe cache keys to processed values and keeps the
 * latest key for each asset ID so content, dependency, and parameter changes produce
 * explicit invalidation reasons on the next evaluation.
 *
 * @category Caching
 */
export class AssetCache<T = unknown> {
	private readonly _entries = new Map<string, AssetCacheEntry<T>>();
	private readonly _assetKeys = new Map<string, string>();

	public constructor(entries?: Iterable<readonly [string, AssetCacheEntry<T>]>) {
		if (!entries) return;
		for (const [key, entry] of entries) {
			this._entries.set(key, entry);
			this._assetKeys.set(entry.assetId, key);
		}
	}

	public get size(): number {
		return this._entries.size;
	}

	public has(cacheKey: string): boolean {
		return this._entries.has(cacheKey);
	}

	public getEntry(cacheKey: string): AssetCacheEntry<T> | undefined {
		return this._entries.get(cacheKey);
	}

	public getByAsset(assetId: string): AssetCacheEntry<T> | undefined {
		const cacheKey = this._assetKeys.get(assetId);
		return cacheKey ? this._entries.get(cacheKey) : undefined;
	}

	public set(row: AssetCacheRow, value: T, storedAt: number = Date.now()): AssetCacheEntry<T> {
		const previousCacheKey = this._assetKeys.get(row.asset);
		const entry: AssetCacheEntry<T> = {
			cacheKey: row.cacheKey,
			assetId: row.asset,
			row,
			value,
			storedAt,
		};
		this._entries.set(row.cacheKey, entry);
		this._assetKeys.set(row.asset, row.cacheKey);
		if (previousCacheKey && previousCacheKey !== row.cacheKey) {
			const stillReferenced = Array.from(this._assetKeys.values()).some(
				(cacheKey) => cacheKey === previousCacheKey,
			);
			if (!stillReferenced) this._entries.delete(previousCacheKey);
		}
		return entry;
	}

	public deleteKey(cacheKey: string): boolean {
		const entry = this._entries.get(cacheKey);
		if (!entry) return false;
		this._entries.delete(cacheKey);
		for (const [assetId, assetKey] of this._assetKeys) {
			if (assetKey === cacheKey && this._entries.has(assetKey) === false) {
				this._assetKeys.delete(assetId);
			}
		}
		return true;
	}

	public invalidateAsset(assetId: string): AssetCacheReport | null {
		const previousCacheKey = this._assetKeys.get(assetId);
		if (!previousCacheKey) return null;
		this._assetKeys.delete(assetId);
		const shared = Array.from(this._assetKeys.values()).some((key) => key === previousCacheKey);
		if (!shared) this._entries.delete(previousCacheKey);
		return {
			asset: assetId,
			reason: AssetCacheReason.ManualInvalidation,
			cacheKey: previousCacheKey,
			previousCacheKey,
			changedFields: [],
			warnings: [],
			message: `Manually invalidated asset "${assetId}" (${previousCacheKey}).`,
		};
	}

	public clear(): void {
		this._entries.clear();
		this._assetKeys.clear();
	}

	public evaluate(table: AssetCacheTable): AssetCacheEvaluation<T> {
		const decisions = table.rows.map((row) => this.evaluateRow(row));
		const reports = decisions.map((decision) => toReport(decision));
		return {
			table,
			decisions,
			reports,
			cacheHits: decisions.filter((decision) => decision.entry !== undefined).length,
			cacheMisses: decisions.filter((decision) => decision.entry === undefined).length,
			invalidated: decisions.filter((decision) => decision.changedFields.length > 0).length,
		};
	}

	public evaluateRow(row: AssetCacheRow): AssetCacheDecision<T> {
		const previousCacheKey = this._assetKeys.get(row.asset);
		const previousEntry = previousCacheKey ? this._entries.get(previousCacheKey) : undefined;
		const previousRow = previousEntry?.row;
		const changedFields: AssetCacheFingerprintField[] = [];

		if (previousRow) {
			if (previousRow.contentHash !== row.contentHash) changedFields.push('contentHash');
			if (previousRow.dependencyHash !== row.dependencyHash) changedFields.push('dependencyHash');
			if (previousRow.parameterHash !== row.parameterHash) changedFields.push('parameterHash');
		}

		const entry = this._entries.get(row.cacheKey);
		const warnings = collectWarnings(row);
		let reason: AssetCacheReason;

		if (changedFields.includes('contentHash')) {
			reason = AssetCacheReason.ContentChanged;
		} else if (changedFields.includes('dependencyHash')) {
			reason = AssetCacheReason.DependencyChanged;
		} else if (changedFields.includes('parameterHash')) {
			reason = AssetCacheReason.ParametersChanged;
		} else if (entry) {
			reason = AssetCacheReason.Hit;
		} else if (row.collision) {
			reason = AssetCacheReason.HashCollision;
		} else if (row.cycle) {
			reason = AssetCacheReason.DependencyCycle;
		} else {
			reason = AssetCacheReason.Miss;
		}

		if (entry) this._assetKeys.set(row.asset, row.cacheKey);

		const report: AssetCacheReport = {
			asset: row.asset,
			reason,
			cacheKey: row.cacheKey,
			...(previousCacheKey ? { previousCacheKey } : {}),
			changedFields,
			warnings,
			message: describeReport(row, reason, previousRow, changedFields, warnings, entry !== undefined),
		};

		return { ...report, row, hit: entry !== undefined, ...(entry ? { entry } : {}) };
	}

	public async getOrCompute(
		row: AssetCacheRow,
		process: (row: AssetCacheRow) => T | Promise<T>,
	): Promise<{ value: T; report: AssetCacheReport; cached: boolean }> {
		const decision = this.evaluateRow(row);
		if (decision.entry) return { value: decision.entry.value, report: toReport(decision), cached: true };

		const value = await process(row);
		this.set(row, value);
		const report = toReport(decision);
		if (report.reason === AssetCacheReason.Hit) report.reason = AssetCacheReason.Miss;
		return { value, report, cached: false };
	}
}

/** Builds the table first, evaluates every cache decision, then processes only cache misses.
 * @category Caching
 */
export async function runAssetCacheTable<T>(
	table: AssetCacheTable,
	options: RunAssetCacheTableOptions<T>,
): Promise<AssetCacheRunResult<T>> {
	const cache = options.cache ?? new AssetCache<T>();
	const evaluation = cache.evaluate(table);
	const values = new Map<string, T>();

	for (const decision of evaluation.decisions) {
		options.onDecision?.(decision);
		if (decision.entry) {
			values.set(decision.asset, decision.entry.value);
			continue;
		}
		const value = await options.process(decision.row);
		cache.set(decision.row, value);
		values.set(decision.asset, value);
	}

	return { table, cache, evaluation, values, reports: evaluation.reports };
}

/** Formats one cache report as a stable, greppable invalidation line.
 * @category Caching
 */
export function formatAssetCacheReport(report: AssetCacheReport): string {
	const details: string[] = [`asset=${report.asset}`, `reason=${report.reason}`, `key=${report.cacheKey}`];
	if (report.previousCacheKey) details.push(`previousKey=${report.previousCacheKey}`);
	if (report.changedFields.length > 0) details.push(`changed=${report.changedFields.join('+')}`);
	for (const warning of report.warnings) details.push(`${warning.code}=${warning.message}`);
	return details.join(' ');
}

export function formatAssetCacheEvaluation<T>(evaluation: AssetCacheEvaluation<T>): string[] {
	return evaluation.reports.map(formatAssetCacheReport);
}

function toReport(decision: AssetCacheDecision<unknown>): AssetCacheReport {
	const { row: _row, hit: _hit, entry: _entry, ...report } = decision;
	return report;
}

function collectWarnings(row: AssetCacheRow): AssetCacheWarning[] {
	const warnings: AssetCacheWarning[] = [];
	if (row.collision) {
		warnings.push({
			code: 'HASH_COLLISION',
			message: `Hash collision in cache-key group of ${row.collision.groupSize}; collision-safe key ordinal ${row.collision.ordinal}.`,
			details: {
				groupSize: row.collision.groupSize,
				ordinal: row.collision.ordinal,
				contentHash: row.collision.contentHash,
			},
		});
	}
	if (row.cycle) {
		warnings.push({
			code: 'DEPENDENCY_CYCLE',
			message: `Dependency cycle: ${row.cycle.path.join(' -> ')}`,
			details: { cycleKey: row.cycle.cycleKey, path: row.cycle.path },
		});
	}
	return warnings;
}

function describeReport(
	row: AssetCacheRow,
	reason: AssetCacheReason,
	previousRow: AssetCacheRow | undefined,
	changedFields: AssetCacheFingerprintField[],
	warnings: AssetCacheWarning[],
	hasEntry: boolean,
): string {
	const oldValues = changedFields.map((field) => `${field}=${previousRow?.[field] ?? '<none>'}`).join(', ');
	const newValues = changedFields.map((field) => `${field}=${row[field]}`).join(', ');

	switch (reason) {
		case AssetCacheReason.ContentChanged:
			return `Content hash changed for "${row.asset}" (${oldValues}; ${newValues}); old cached result is invalid.`;
		case AssetCacheReason.DependencyChanged:
			return `Dependency hash changed for "${row.asset}" (${oldValues}; ${newValues}); old cached result is invalid.`;
		case AssetCacheReason.ParametersChanged:
			return `Processing parameters changed for "${row.asset}" (${oldValues}; ${newValues}); old cached result is invalid.`;
		case AssetCacheReason.Hit:
			return `Cache hit for "${row.asset}" with matching content, dependency, and parameter fingerprints.`;
		case AssetCacheReason.HashCollision:
			return `Hash collision handled for "${row.asset}"; using collision-disambiguated key and recomputing.`;
		case AssetCacheReason.DependencyCycle:
			return `Dependency cycle detected for "${row.asset}"; deterministic cyclic fingerprint used and processing is required.`;
		case AssetCacheReason.ManualInvalidation:
			return `Cache entry manually invalidated for "${row.asset}".`;
		case AssetCacheReason.Miss:
		default:
			return hasEntry
				? `Cache entry available for "${row.asset}".`
				: `No matching cache entry for "${row.asset}"; processing required.${warnings.length > 0 ? ` ${warnings.map((warning) => warning.message).join(' ')}` : ''}`;
	}
}
