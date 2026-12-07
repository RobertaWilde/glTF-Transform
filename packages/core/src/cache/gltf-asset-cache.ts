import type { Document } from '../document.js';
import { BufferUtils } from '../utils/buffer-utils.js';
import {
	type AssetCacheTable,
	type AssetInput,
	type BuildAssetCacheTableOptions,
	buildAssetCacheTable,
} from './asset-cache-table.js';
import type { HashInput } from './hash.js';

export interface CreateGltfAssetInputsOptions {
	/** ID for the root glTF document row. Defaults to `gltf-document`. */
	documentId?: string;
	/**
	 * Raw bytes of the glTF/GLB document itself. When omitted, the root row has no
	 * direct content; its fingerprint is driven by the listed texture/accessor dependencies.
	 */
	documentContent?: HashInput;
	/** Include embedded or loaded texture image bytes as dependency assets. Defaults to `true`. */
	includeTextures?: boolean;
	/** Include accessor vertex/index data as dependency assets. Defaults to `false`. */
	includeAccessors?: boolean;
}

export interface CreateGltfAssetCacheTableOptions extends CreateGltfAssetInputsOptions, BuildAssetCacheTableOptions {}

/**
 * Converts a loaded {@link Document} into asset rows for cache fingerprinting.
 *
 * Texture image bytes are the primary dependency for the "edited texture still uses
 * the old cache" case. Pass the original GLB/JSON bytes as `documentContent` when the
 * glTF metadata or structure itself must also participate in the root content hash.
 *
 * @category Caching
 */
export function createGltfAssetInputs(document: Document, options: CreateGltfAssetInputsOptions = {}): AssetInput[] {
	const includeTextures = options.includeTextures ?? true;
	const includeAccessors = options.includeAccessors ?? false;
	const inputs: AssetInput[] = [];
	const dependencyIds: string[] = [];

	if (includeTextures) {
		document
			.getRoot()
			.listTextures()
			.forEach((texture, index) => {
				const uri = texture.getURI();
				const name = texture.getName();
				const assetId = `texture:${index}:${uri || name || 'image'}`;
				dependencyIds.push(assetId);
				inputs.push({
					id: assetId,
					content: texture.getImage() ?? undefined,
					parameters: {
						name,
						uri,
						mimeType: texture.getMimeType(),
					},
				});
			});
	}

	if (includeAccessors) {
		document
			.getRoot()
			.listAccessors()
			.forEach((accessor, index) => {
				const array = accessor.getArray();
				if (!array) return;
				const assetId = `accessor:${index}:${accessor.getName() || accessor.getType()}`;
				dependencyIds.push(assetId);
				inputs.push({
					id: assetId,
					content: BufferUtils.toView(array),
					parameters: {
						name: accessor.getName(),
						type: accessor.getType(),
						componentType: accessor.getComponentType(),
						count: accessor.getCount(),
						normalized: accessor.getNormalized(),
						sparse: accessor.getSparse(),
					},
				});
			});
	}

	inputs.unshift({
		id: options.documentId ?? 'gltf-document',
		content: options.documentContent ?? undefined,
		dependencies: dependencyIds,
	});

	return inputs;
}

/** Builds the glTF-specific asset cache table before any transform or processing runs.
 * @category Caching
 */
export function createGltfAssetCacheTable(
	document: Document,
	options: CreateGltfAssetCacheTableOptions = {},
): AssetCacheTable {
	const { documentId, documentContent, includeTextures, includeAccessors, ...tableOptions } = options;
	const inputs = createGltfAssetInputs(document, {
		documentId,
		documentContent,
		includeTextures,
		includeAccessors,
	});
	return buildAssetCacheTable(inputs, tableOptions);
}
