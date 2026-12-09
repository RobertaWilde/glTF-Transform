import {
	Accessor,
	type AnimationSampler,
	ComponentTypeToTypedArray,
	type Document,
	type GLTF,
	MathUtils,
	PropertyType,
	Root,
	type Transform,
	type TypedArray,
} from '@gltf-transform/core';
import { resampleDebug } from 'keyframe-resample';
import { dedup } from './dedup.js';
import { assignDefaults, createTransform } from './utils.js';

const NAME = 'resample';

const EMPTY_ARRAY = new Float32Array(0);
const FRAME_RATE_EPSILON = 1e-6;

type SamplingMode = 'step' | 'lerp' | 'slerp';

export interface ResampleOptions {
	ready?: Promise<void>;
	resample?: unknown; // glTF-Transform/issues/996
	/**
	 * Maximum deviation allowed when sampling the compressed animation, in animation units. For
	 * rotation tracks the deviation is measured as an angle in radians.
	 */
	tolerance?: number;
	/**
	 * Playback frame rates used to verify the compressed animation before replacing keyframes.
	 * Default 60 and 120 fps.
	 */
	frameRates?: number[];
	/**
	 * Whether to perform cleanup steps after completing the operation. Recommended, and enabled by
	 * default. Cleanup removes temporary resources created during the operation, but may also remove
	 * pre-existing unused or duplicate resources in the {@link Document}. Applications that require
	 * keeping these resources may need to disable cleanup, instead calling {@link dedup} and
	 * {@link prune} manually (with customized options) later in the processing pipeline.
	 * @experimental
	 */
	cleanup?: boolean;
}

const RESAMPLE_DEFAULTS: Required<ResampleOptions> = {
	ready: Promise.resolve(),
	resample: resampleDebug,
	tolerance: 1e-5,
	frameRates: [60, 120],
	cleanup: true,
};

/**
 * Resample {@link AnimationChannel AnimationChannels}, losslessly deduplicating keyframes to
 * reduce file size. Duplicate keyframes are commonly present in animation 'baked' by the
 * authoring software to apply IK constraints or other software-specific features.
 *
 * Optionally, a WebAssembly implementation from the
 * [`keyframe-resample`](https://github.com/donmccurdy/keyframe-resample-wasm) library may be
 * provided. The WebAssembly version is usually much faster at processing large animation
 * sequences, but may not be compatible with all runtimes and JavaScript build tools.
 *
 * Result: (0,0,0,0,1,1,1,0,0,0,0,0,0,0) → (0,0,1,1,0,0)
 *
 * Example:
 *
 * ```
 * import { resample } from '@gltf-transform/functions';
 * import { ready, resample as resampleWASM } from 'keyframe-resample';
 *
 * // JavaScript (slower)
 * await document.transform(resample());
 *
 * // WebAssembly (faster)
 * await document.transform(resample({ ready, resample: resampleWASM }));
 * ```
 *
 * @privateRemarks Implementation based on THREE.KeyframeTrack#optimize().
 * @category Transforms
 */
export function resample(_options: ResampleOptions = RESAMPLE_DEFAULTS): Transform {
	const options = assignDefaults(RESAMPLE_DEFAULTS, _options);

	return createTransform(NAME, async (document: Document): Promise<void> => {
		const accessorsVisited = new Set<Accessor>();
		const srcAccessorCount = document.getRoot().listAccessors().length;
		const logger = document.getLogger();

		const ready = options.ready;
		const resample = options.resample as typeof resampleDebug;
		const frameRates = options.frameRates.filter((fps) => Number.isFinite(fps) && fps > 0);

		await ready;

		for (const animation of document.getRoot().listAnimations()) {
			const samplerTargetPaths = new Map<AnimationSampler, GLTF.AnimationChannelTargetPath>();
			for (const channel of animation.listChannels()) {
				samplerTargetPaths.set(channel.getSampler()!, channel.getTargetPath()!);
			}

			for (const sampler of animation.listSamplers()) {
				const samplerInterpolation = sampler.getInterpolation();

				if (samplerInterpolation === 'STEP' || samplerInterpolation === 'LINEAR') {
					const input = sampler.getInput()!;
					const output = sampler.getOutput()!;

					accessorsVisited.add(input);
					accessorsVisited.add(output);

					// biome-ignore format: Readability.
					const tmpTimes = toFloat32Array(
						input.getArray()!,
						input.getComponentType(),
						input.getNormalized()
					);
					const tmpValues = toFloat32Array(
						output.getArray()!,
						output.getComponentType(),
						output.getNormalized(),
					);

					const elementSize = tmpValues.length / tmpTimes.length;
					const srcCount = tmpTimes.length;
					let dstCount: number;
					let samplingMode: SamplingMode;

					if (samplerInterpolation === 'STEP') {
						samplingMode = 'step';
						dstCount = resample(tmpTimes, tmpValues, samplingMode, options.tolerance);
					} else if (samplerTargetPaths.get(sampler) === 'rotation') {
						samplingMode = 'slerp';
						dstCount = resample(tmpTimes, tmpValues, samplingMode, options.tolerance);
					} else {
						samplingMode = 'lerp';
						dstCount = resample(tmpTimes, tmpValues, samplingMode, options.tolerance);
					}

					if (dstCount < srcCount && !exceedsSamplingError(
						toFloat32Array(input.getArray()!, input.getComponentType(), input.getNormalized()),
						toFloat32Array(output.getArray()!, output.getComponentType(), output.getNormalized()),
						tmpTimes,
						tmpValues,
						dstCount,
						elementSize,
						samplingMode,
						options.tolerance,
						frameRates,
					)) {
						// Clone the input/output accessors, without cloning their underlying
						// arrays. Then assign the resampled data.
						const srcTimes = input.getArray()!;
						const srcValues = output.getArray()!;

						const dstTimes = fromFloat32Array(
							new Float32Array(tmpTimes.buffer, tmpTimes.byteOffset, dstCount),
							input.getComponentType(),
							input.getNormalized(),
						);
						const dstValues = fromFloat32Array(
							new Float32Array(tmpValues.buffer, tmpValues.byteOffset, dstCount * elementSize),
							output.getComponentType(),
							output.getNormalized(),
						);

						input.setArray(EMPTY_ARRAY);
						output.setArray(EMPTY_ARRAY);

						sampler.setInput(input.clone().setArray(dstTimes));
						sampler.setOutput(output.clone().setArray(dstValues));

						input.setArray(srcTimes);
						output.setArray(srcValues);
					}
				}
			}
		}

		for (const accessor of Array.from(accessorsVisited.values())) {
			const used = accessor.listParents().some((p) => !(p instanceof Root));
			if (!used) accessor.dispose();
		}

		// Resampling may result in duplicate input or output sampler
		// accessors. Find and remove the duplicates after processing.
		const dstAccessorCount = document.getRoot().listAccessors().length;
		if (dstAccessorCount > srcAccessorCount && options.cleanup) {
			await document.transform(dedup({ propertyTypes: [PropertyType.ACCESSOR] }));
		}

		logger.debug(`${NAME}: Complete.`);
	});
}

/**
 * Checks the compressed keyframe track against the original track at the requested playback
 * frame rates. A rejected candidate keeps the original track, so dense transitions cannot be
 * collapsed beyond the configured tolerance.
 */
function exceedsSamplingError(
	srcTimes: Float32Array,
	srcValues: Float32Array,
	dstTimes: Float32Array,
	dstValues: Float32Array,
	dstCount: number,
	elementSize: number,
	samplingMode: SamplingMode,
	tolerance: number,
	frameRates: number[],
): boolean {
	if (srcTimes.length < 2 || dstCount < 2 || frameRates.length === 0) return false;

	const srcCount = srcTimes.length;
	const startTime = srcTimes[0];
	const endTime = srcTimes[srcCount - 1];
	const duration = endTime - startTime;
	if (!(duration > 0)) return false;

	const srcSample = new Float32Array(elementSize);
	const dstSample = new Float32Array(elementSize);
	const rotationTolerance = tolerance * 2 + Number.EPSILON;
	const maxFrameRate = Math.max(...frameRates);
	const sampleStep = 1 / maxFrameRate;
	let sampleTime = startTime;
	let srcIndex = 0;
	let dstIndex = 0;

	const exceedsSampleError = (time: number): boolean => {
		srcIndex = seekSegment(srcTimes, srcCount, srcIndex, time);
		dstIndex = seekSegment(dstTimes, dstCount, dstIndex, time);

		sampleValues(srcTimes, srcValues, srcCount, srcIndex, time, srcSample, samplingMode);
		sampleValues(dstTimes, dstValues, dstCount, dstIndex, time, dstSample, samplingMode);

		if (samplingMode === 'slerp' && elementSize === 4) {
			return !(getQuaternionAngle(srcSample, dstSample) <= rotationTolerance);
		}

		for (let i = 0; i < elementSize; i++) {
			if (!(Math.abs(srcSample[i] - dstSample[i]) <= tolerance)) return true;
		}

		return false;
	};

	for (let sourceIndex = 0; sourceIndex < srcCount; sourceIndex++) {
		const intervalEnd = srcTimes[sourceIndex];

		// Sample source keyframes, plus any intermediate samples needed to cover the
		// highest requested playback frame rate.
		while (sampleTime + sampleStep < intervalEnd - FRAME_RATE_EPSILON) {
			sampleTime += sampleStep;
			if (exceedsSampleError(sampleTime)) return true;
		}
		sampleTime = intervalEnd;
		if (exceedsSampleError(intervalEnd)) return true;
	}

	return false;
}

function seekSegment(times: Float32Array, count: number, index: number, time: number): number {
	while (index < count - 2 && times[index + 1] <= time) index++;
	return index;
}

function sampleValues(
	times: Float32Array,
	values: Float32Array,
	count: number,
	index: number,
	time: number,
	target: Float32Array,
	samplingMode: SamplingMode,
): void {
	const elementSize = target.length;
	const lastIndex = count - 1;
	const offset = index * elementSize;
	const nextOffset = offset + elementSize;

	if (time <= times[0]) {
		for (let i = 0; i < elementSize; i++) target[i] = values[offset + i];
		return;
	}

	if (time >= times[lastIndex]) {
		const lastOffset = lastIndex * elementSize;
		for (let i = 0; i < elementSize; i++) target[i] = values[lastOffset + i];
		return;
	}

	if (samplingMode === 'step') {
		for (let i = 0; i < elementSize; i++) target[i] = values[offset + i];
		return;
	}

	const timePrev = times[index];
	const timeNext = times[index + 1];
	const mix = (time - timePrev) / (timeNext - timePrev);

	if (samplingMode === 'slerp') {
		slerpValues(target, values, offset, nextOffset, mix, elementSize);
	} else {
		for (let i = 0; i < elementSize; i++) {
			target[i] = values[offset + i] * (1 - mix) + values[nextOffset + i] * mix;
		}
	}
}

function slerpValues(
	target: Float32Array,
	values: Float32Array,
	offsetA: number,
	offsetB: number,
	mix: number,
	elementSize: number,
): void {
	let cosom = 0;
	for (let i = 0; i < elementSize; i++) cosom += values[offsetA + i] * values[offsetB + i];
	const sign = cosom < 0 ? -1 : 1;
	cosom = Math.abs(cosom);

	const omega = Math.acos(Math.min(cosom, 1));
	const sinom = Math.sin(omega);
	let scaleA: number;
	let scaleB: number;

	if (1 - cosom > 1e-6 && sinom > 0) {
		scaleA = Math.sin((1 - mix) * omega) / sinom;
		scaleB = Math.sin(mix * omega) / sinom;
	} else {
		scaleA = 1 - mix;
		scaleB = mix;
	}

	for (let i = 0; i < elementSize; i++) {
		target[i] = values[offsetA + i] * scaleA + values[offsetB + i] * scaleB * sign;
	}
}

function getQuaternionAngle(a: Float32Array, b: Float32Array): number {
	const dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
	const lengthA = Math.sqrt(a[0] * a[0] + a[1] * a[1] + a[2] * a[2] + a[3] * a[3]);
	const lengthB = Math.sqrt(b[0] * b[0] + b[1] * b[1] + b[2] * b[2] + b[3] * b[3]);
	const scale = Math.sqrt(lengthA * lengthB);
	if (!Number.isFinite(scale) || scale === 0) return Infinity;

	const sign = dot < 0 ? -1 : 1;
	let diffSq = 0;
	let sumSq = 0;
	for (let i = 0; i < 4; i++) {
		const diff = a[i] - sign * b[i];
		const sum = a[i] + sign * b[i];
		diffSq += diff * diff;
		sumSq += sum * sum;
	}

	return 4 * Math.atan2(Math.sqrt(diffSq) / scale, Math.sqrt(sumSq) / scale);
}

/** Returns a copy of the source array, as a denormalized Float32Array. */
function toFloat32Array(
	srcArray: TypedArray,
	componentType: GLTF.AccessorComponentType,
	normalized: boolean,
): Float32Array {
	if (srcArray instanceof Float32Array) return srcArray.slice();
	const dstArray = new Float32Array(srcArray);
	if (!normalized) return dstArray;

	for (let i = 0; i < dstArray.length; i++) {
		dstArray[i] = MathUtils.decodeNormalizedInt(dstArray[i], componentType);
	}

	return dstArray;
}

/** Returns a copy of the source array, with specified component type and normalization. */
function fromFloat32Array(
	srcArray: Float32Array,
	componentType: GLTF.AccessorComponentType,
	normalized: boolean,
): TypedArray {
	if (componentType === Accessor.ComponentType.FLOAT) return srcArray.slice();
	const TypedArray = ComponentTypeToTypedArray[componentType];
	const dstArray = new TypedArray(srcArray.length);

	for (let i = 0; i < dstArray.length; i++) {
		dstArray[i] = normalized ? MathUtils.encodeNormalizedInt(srcArray[i], componentType) : srcArray[i];
	}

	return dstArray;
}
