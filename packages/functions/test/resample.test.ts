import { deepEqual, ok, strictEqual } from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Accessor, type AnimationSampler, Document } from '@gltf-transform/core';
import { resample } from '@gltf-transform/functions';
import { logger, quat } from '@gltf-transform/test-utils';

describe('functions::resample', () => {
	test('all', async () => {
		const doc = new Document().setLogger(logger);

		const inArray = new Uint8Array([0, 1, 2, 3, 4, 5, 6]);
		const outArray = new Uint8Array([1, 1, 1, 1, 1, 1, 1, 2, 1, 3, 1, 4, 1, 5]);
		const outSplineArray = new Uint8Array([
			0, 0, 1, 1, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 1, 2, 0, 0, 0, 0, 1, 3, 0, 0, 0, 0, 1, 4, 0, 0,
			0, 0, 1, 5, 0, 0,
		]);

		const input = doc.createAccessor('input').setType(Accessor.Type.SCALAR).setArray(inArray);
		const output = doc.createAccessor('output').setType(Accessor.Type.VEC2).setArray(outArray);
		const outputSpline = doc.createAccessor('outputSpline').setType(Accessor.Type.VEC2).setArray(outSplineArray);

		const samplerA = doc.createAnimationSampler().setInterpolation('STEP').setInput(input).setOutput(output);
		const samplerB = samplerA.clone().setInterpolation('LINEAR');
		const samplerC = samplerA.clone().setOutput(outputSpline).setInterpolation('CUBICSPLINE');

		doc.createAnimation().addSampler(samplerA).addSampler(samplerB).addSampler(samplerC);

		await doc.transform(resample());

		strictEqual(doc.getRoot().listAccessors().length, 6, 'splits shared accessors');

		// Merge duplicate keyframes.
		deepEqual(toArray(samplerA.getInput()), [0, 2, 3, 4, 5, 6], 'STEP input');
		deepEqual(toArray(samplerA.getOutput()), [1, 1, 1, 1, 1, 2, 1, 3, 1, 4, 1, 5], 'STEP output');

		// Merge colinear keyframes.
		deepEqual(toArray(samplerB.getInput()), [0, 2, 6], 'LINEAR input');
		deepEqual(toArray(samplerB.getOutput()), [1, 1, 1, 1, 1, 5], 'LINEAR output');

		// No change.
		deepEqual(toArray(samplerC.getInput()), Array.from(inArray), 'CUBICSPLINE input (unchanged)');
		deepEqual(toArray(samplerC.getOutput()), Array.from(outSplineArray), 'CUBICSPLINE output (unchanged)');
	});

	test('rotation', async () => {
		const doc = new Document().setLogger(logger);

		const inArray = new Uint8Array([0, 1, 2, 3, 4, 5, 6]);
		const outArray = new Float32Array([
			...quat.fromEuler([], 0, 0, 0),
			...quat.fromEuler([], 45, 0, 0),
			...quat.fromEuler([], 90, 0, 0),
			...quat.fromEuler([], 135, 0, 0),
			...quat.fromEuler([], 180, 0, 0), // resampling can't create >=180º steps!
			...quat.fromEuler([], 225, 0, 0),
			...quat.fromEuler([], 270, 0, 0),
		]);

		const input = doc.createAccessor('input').setType(Accessor.Type.SCALAR).setArray(inArray);
		const output = doc.createAccessor('output').setType(Accessor.Type.VEC4).setArray(outArray);
		const sampler = doc.createAnimationSampler().setInterpolation('LINEAR').setInput(input).setOutput(output);
		const channel = doc.createAnimationChannel().setTargetPath('rotation').setSampler(sampler);
		doc.createAnimation().addChannel(channel).addSampler(sampler);

		await doc.transform(resample());

		deepEqual(toArray(sampler.getInput()), [0, 3, 6], 'input');
		deepEqual(
			toArray(sampler.getOutput()),
			// biome-ignore format: Readability.
			[
			0, 0, 0, 1,
			0.9238795042037964, 0, 0, 0.3826834261417389,
			0.7071067690849304, 0, -0, -0.7071067690849304
		],
			'output',
		);
	});

	test('sampled poses at 60 and 120 fps', async () => {
		const doc = new Document().setLogger(logger);
		const frames = 60;
		const duration = 2;
		const times = new Float32Array(frames);
		const translations = new Float32Array(frames * 3);
		const rotations = new Float32Array(frames * 4);

		for (let i = 0; i < frames; i++) {
			const mix = i / (frames - 1);
			const time = mix * duration;
			const ripple = 5e-5 * Math.sin(mix * Math.PI * 8);
			const angle = mix * Math.PI * 2 + ripple;
			times[i] = time;
			translations.set([mix + ripple, mix * 0.5 - ripple, -mix * 0.25], i * 3);
			const rotation = quat.setAxisAngle(quat.create(), [0, 1, 0], angle);
			rotations.set(rotation, i * 4);
		}

		const translationSampler = createSampler(
			doc,
			times,
			translations,
			Accessor.Type.VEC3,
			'translation',
		);
		const rotationSampler = createSampler(doc, times, rotations, Accessor.Type.VEC4, 'rotation');

		await doc.transform(resample());

		const dstTimes = Array.from(translationSampler.getInput()!.getArray()!);
		const dstTranslations = Array.from(translationSampler.getOutput()!.getArray()!);
		const dstRotations = Array.from(rotationSampler.getOutput()!.getArray()!);

		for (const fps of [60, 120]) {
			for (let frame = 0; frame <= duration * fps; frame++) {
				const time = frame / fps;
				const expectedTranslation = sampleArray(Array.from(times), Array.from(translations), 3, time);
				const actualTranslation = sampleArray(dstTimes, dstTranslations, 3, time);
				const expectedRotation = sampleQuaternion(Array.from(times), Array.from(rotations), time);
				const actualRotation = sampleQuaternion(dstTimes, dstRotations, time);

				for (let i = 0; i < 3; i++) {
					ok(
						Math.abs(expectedTranslation[i] - actualTranslation[i]) <= 1.1e-5,
						`translation ${fps}fps @ ${time}s`,
					);
				}

				ok(quaternionAngle(expectedRotation, actualRotation) <= 2.2e-5, `rotation ${fps}fps @ ${time}s`);
			}
		}
	});

	test('batch 1000 animations', async () => {
		const doc = new Document().setLogger(logger);
		const buffer = doc.createBuffer();
		const frames = 30;

		for (let animationIndex = 0; animationIndex < 1000; animationIndex++) {
			const node = doc.createNode(`Node${animationIndex}`);
			const animation = doc.createAnimation(`Animation${animationIndex}`);
			const times = new Float32Array(frames);
			const values = new Float32Array(frames * 3);

			for (let i = 0; i < frames; i++) {
				const mix = i / (frames - 1);
				times[i] = mix * 2;
				values.set(
					[
						Math.sin(mix * Math.PI * (animationIndex % 7 + 1)),
						Math.cos(mix * Math.PI * (animationIndex % 5 + 1)),
						mix,
					],
					i * 3,
				);
			}

			const input = doc
				.createAccessor(`Time${animationIndex}`)
				.setType(Accessor.Type.SCALAR)
				.setArray(times)
				.setBuffer(buffer);
			const output = doc
				.createAccessor(`Translation${animationIndex}`)
				.setType(Accessor.Type.VEC3)
				.setArray(values)
				.setBuffer(buffer);
			const sampler = doc.createAnimationSampler().setInput(input).setOutput(output);
			const channel = doc
				.createAnimationChannel()
				.setTargetNode(node)
				.setTargetPath('translation')
				.setSampler(sampler);
			animation.addSampler(sampler).addChannel(channel);
		}

		await doc.transform(resample());

		strictEqual(doc.getRoot().listAnimations().length, 1000, 'animation count');
		for (const animation of doc.getRoot().listAnimations()) {
			const sampler = animation.listSamplers()[0];
			ok(sampler.getInput()!.getCount() > 1, `${animation.getName()} input`);
			ok(sampler.getOutput()!.getCount() > 1, `${animation.getName()} output`);
			strictEqual(sampler.getInput()!.getCount(), sampler.getOutput()!.getCount(), 'matching counts');
		}
	});
});

function toArray(accessor: Accessor): number[] {
	return Array.from(accessor.getArray());
}

function createSampler(
	doc: Document,
	times: Float32Array,
	values: Float32Array,
	type: 'VEC3' | 'VEC4',
	path: 'translation' | 'rotation',
): AnimationSampler {
	const input = doc.createAccessor().setType(Accessor.Type.SCALAR).setArray(times);
	const output = doc.createAccessor().setType(type).setArray(values);
	const sampler = doc.createAnimationSampler().setInput(input).setOutput(output);
	const channel = doc.createAnimationChannel().setTargetPath(path).setSampler(sampler);
	doc.createAnimation().addSampler(sampler).addChannel(channel);
	return sampler;
}

function sampleArray(times: number[], values: number[], elementSize: number, time: number): number[] {
	let index = 0;
	while (index < times.length - 2 && times[index + 1] <= time) index++;

	if (time <= times[0]) return values.slice(0, elementSize);
	if (time >= times[times.length - 1]) {
		return values.slice((times.length - 1) * elementSize, times.length * elementSize);
	}

	const mix = (time - times[index]) / (times[index + 1] - times[index]);
	const result = new Array<number>(elementSize);
	for (let i = 0; i < elementSize; i++) {
		result[i] = values[index * elementSize + i] * (1 - mix) + values[(index + 1) * elementSize + i] * mix;
	}
	return result;
}

function sampleQuaternion(times: number[], values: number[], time: number): number[] {
	let index = 0;
	while (index < times.length - 2 && times[index + 1] <= time) index++;

	if (time <= times[0]) return values.slice(0, 4);
	if (time >= times[times.length - 1]) return values.slice((times.length - 1) * 4, times.length * 4);

	const mix = (time - times[index]) / (times[index + 1] - times[index]);
	const result = [0, 0, 0, 0];
	quat.slerp(
		result,
		values.slice(index * 4, index * 4 + 4),
		values.slice((index + 1) * 4, (index + 1) * 4 + 4),
		mix,
	);
	return result;
}

function quaternionAngle(a: number[], b: number[]): number {
	const dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
	const sign = dot < 0 ? -1 : 1;
	let diffSq = 0;
	let sumSq = 0;
	for (let i = 0; i < 4; i++) {
		const diff = a[i] - sign * b[i];
		const sum = a[i] + sign * b[i];
		diffSq += diff * diff;
		sumSq += sum * sum;
	}
	return 4 * Math.atan2(Math.sqrt(diffSq), Math.sqrt(sumSq));
}
