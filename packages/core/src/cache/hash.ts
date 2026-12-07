const XXH64_PRIME_1 = 0x9e3779b185ebca87n;
const XXH64_PRIME_2 = 0xc2b2ae3d27d4eb4fn;
const XXH64_PRIME_3 = 0x165667b19e3779f9n;
const XXH64_PRIME_4 = 0x85ebca77c2b2ae63n;
const XXH64_PRIME_5 = 0x27d4eb2f165667c5n;
const UINT64_MASK = (1n << 64n) - 1n;

export type HashInput = Uint8Array | ArrayBuffer | ArrayBufferView | string;

export interface AssetHasher {
	readonly name: string;
	hashBytes(data: Uint8Array, seed?: number): string;
}

export class Xxh64AssetHasher implements AssetHasher {
	readonly name = 'xxh64-v1';

	public hashBytes(data: Uint8Array, seed = 0): string {
		return xxh64(data, seed >>> 0);
	}

	public hashValue(value: unknown): string {
		return this.hashBytes(new TextEncoder().encode(canonicalizeValue(value)));
	}
}

export function toUint8Array(input: HashInput): Uint8Array {
	if (typeof input === 'string') return new TextEncoder().encode(input);
	if (input instanceof Uint8Array) return input;
	if (input instanceof ArrayBuffer) return new Uint8Array(input);
	if (ArrayBuffer.isView(input)) {
		return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
	}
	throw new TypeError('Asset content must be a string, Uint8Array, ArrayBuffer, or ArrayBufferView.');
}

/** Computes the default fast 64-bit content hash for bytes, text, an ArrayBuffer, or a binary view.
 * @category Caching
 */
export function hashBytes(input: HashInput, seed = 0): string {
	return new Xxh64AssetHasher().hashBytes(toUint8Array(input), seed);
}

/** Stable canonical serialization used for processing-parameter fingerprints.
 * @category Caching
 */
export function hashCanonicalValue(value: unknown): string {
	return new Xxh64AssetHasher().hashValue(value);
}

/** Returns a deterministic canonical string for parameters, including sorted object keys.
 * @category Caching
 */
export function canonicalizeValue(value: unknown, seen: WeakMap<object, string> = new WeakMap()): string {
	if (value === undefined || value === null) return 'null';

	if (typeof value === 'string') return JSON.stringify(value);
	if (typeof value === 'boolean') return value ? 'true' : 'false';
	if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null';
	if (typeof value === 'bigint') return `bigint:${value.toString(10)}`;
	if (typeof value === 'function') return `function:${value.name || '<anonymous>'}:${value.toString()}`;

	if (value instanceof Uint8Array) {
		return `bytes:${hashBytes(value)}:${value.byteLength}`;
	}
	if (ArrayBuffer.isView(value)) {
		const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
		return `view:${value.constructor.name}:${hashBytes(bytes)}:${value.byteLength}`;
	}
	if (value instanceof ArrayBuffer) {
		return `arraybuffer:${hashBytes(new Uint8Array(value))}:${value.byteLength}`;
	}
	if (value instanceof Date) return `date:${value.toISOString()}`;
	if (value instanceof RegExp) return `regexp:${value.source}:${value.flags}`;

	if (value instanceof Map) {
		const entries = Array.from(value.entries()).map(([key, item]) => {
			return `${canonicalizeValue(key, seen)}=>${canonicalizeValue(item, seen)}`;
		});
		entries.sort();
		return `map:[${entries.join(',')}]`;
	}

	if (value instanceof Set) {
		const entries = Array.from(value.values()).map((item) => canonicalizeValue(item, seen));
		entries.sort();
		return `set:[${entries.join(',')}]`;
	}

	if (typeof value === 'object') {
		const existing = seen.get(value);
		if (existing) return existing;

		seen.set(value, 'cycle');

		if (typeof (value as { toJSON?: () => unknown }).toJSON === 'function') {
			const serialized = canonicalizeValue((value as { toJSON: () => unknown }).toJSON(), seen);
			seen.delete(value);
			return serialized;
		}

		const record = value as Record<string, unknown>;
		const keys = Object.keys(record).sort();
		const entries = keys.map((key) => `${JSON.stringify(key)}:${canonicalizeValue(record[key], seen)}`);
		seen.delete(value);
		return `object:{${entries.join(',')}}`;
	}

	return String(value);
}

function rotl64(value: bigint, rotation: number): bigint {
	value &= UINT64_MASK;
	return ((value << BigInt(rotation)) | (value >> BigInt(64 - rotation))) & UINT64_MASK;
}

function xxh64Round(accumulator: bigint, lane: bigint): bigint {
	let result = (accumulator + ((lane * XXH64_PRIME_2) & UINT64_MASK)) & UINT64_MASK;
	result = rotl64(result, 31);
	return (result * XXH64_PRIME_1) & UINT64_MASK;
}

function xxh64MergeRound(accumulator: bigint, lane: bigint): bigint {
	const rounded = xxh64Round(0n, lane);
	const result = accumulator ^ rounded;
	return (result * XXH64_PRIME_1 + XXH64_PRIME_4) & UINT64_MASK;
}

function xxh64(data: Uint8Array, seed: number): string {
	const length = data.byteLength;
	const view = new DataView(data.buffer, data.byteOffset, length);
	let offset = 0;
	let hash: bigint;

	if (length >= 32) {
		let v1 = (BigInt(seed) + XXH64_PRIME_1 + XXH64_PRIME_2) & UINT64_MASK;
		let v2 = (BigInt(seed) + XXH64_PRIME_2) & UINT64_MASK;
		let v3 = BigInt(seed) & UINT64_MASK;
		let v4 = (BigInt(seed) - XXH64_PRIME_1) & UINT64_MASK;

		for (; offset + 32 <= length; offset += 32) {
			v1 = xxh64Round(v1, view.getBigUint64(offset, true));
			v2 = xxh64Round(v2, view.getBigUint64(offset + 8, true));
			v3 = xxh64Round(v3, view.getBigUint64(offset + 16, true));
			v4 = xxh64Round(v4, view.getBigUint64(offset + 24, true));
		}

		hash = (rotl64(v1, 1) + rotl64(v2, 7) + rotl64(v3, 12) + rotl64(v4, 18)) & UINT64_MASK;
		hash = xxh64MergeRound(hash, v1);
		hash = xxh64MergeRound(hash, v2);
		hash = xxh64MergeRound(hash, v3);
		hash = xxh64MergeRound(hash, v4);
	} else {
		hash = (BigInt(seed) + XXH64_PRIME_5) & UINT64_MASK;
	}

	hash = (hash + BigInt(length)) & UINT64_MASK;

	for (; offset + 8 <= length; offset += 8) {
		const lane = xxh64Round(0n, view.getBigUint64(offset, true));
		hash ^= lane;
		hash = (rotl64(hash, 27) * XXH64_PRIME_1 + XXH64_PRIME_4) & UINT64_MASK;
	}

	if (offset + 4 <= length) {
		hash ^= BigInt(view.getUint32(offset, true)) * XXH64_PRIME_1;
		hash = (rotl64(hash, 23) * XXH64_PRIME_2 + XXH64_PRIME_3) & UINT64_MASK;
		offset += 4;
	}

	for (; offset < length; offset += 1) {
		hash ^= BigInt(data[offset]!) * XXH64_PRIME_5;
		hash = (rotl64(hash, 11) * XXH64_PRIME_1) & UINT64_MASK;
	}

	hash ^= hash >> 33n;
	hash = (hash * XXH64_PRIME_2) & UINT64_MASK;
	hash ^= hash >> 29n;
	hash = (hash * XXH64_PRIME_3) & UINT64_MASK;
	hash ^= hash >> 32n;

	return hash.toString(16).padStart(16, '0');
}
