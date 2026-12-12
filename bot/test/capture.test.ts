import assert from 'node:assert/strict';
import { test } from 'node:test';
import { UserTrack, type CaptureOptions } from '../src/voice/UserTrack.js';

const FRAME_BYTES = 640; // 20 мс, 16 кГц моно

function frame(level: number): Buffer {
	const b = Buffer.alloc(FRAME_BYTES);
	for (let i = 0; i < FRAME_BYTES / 2; i++) {
		b.writeInt16LE(i % 2 ? level : -level, i * 2);
	}
	return b;
}

function options(now: number, extra: Partial<CaptureOptions> = {}): CaptureOptions {
	return {
		since: now - 700,
		speechCountsFrom: now - 300,
		silenceEndMs: 200,
		maxUtteranceMs: 5_000,
		noSpeechDeadline: now + 1_000,
		rmsThreshold: 500,
		signal: new AbortController().signal,
		...extra,
	};
}

test('фраза заканчивается паузой; буфер до нажатия попадает в запись', async () => {
	const track = new UserTrack('u');
	const start = Date.now();
	track.push(frame(3000), start - 100); // начал говорить чуть раньше, чем пришло событие нажатия
	const captured = track.capture(options(start));
	for (let i = 1; i <= 5; i++) {
		track.push(frame(3000), start + i * 20);
	}
	// Дальше тишина: Discord перестаёт присылать пакеты.
	const utterance = await captured;
	assert.ok(utterance);
	// 6 кадров речи + разрыв между кадрами (start-100 → start+20) в 100 мс, заполненный тишиной
	assert.equal(utterance.pcm.length, 6 * FRAME_BYTES + 5 * FRAME_BYTES);
	assert.ok(Date.now() - start >= 200);
});

test('никто не заговорил до дедлайна → null', async () => {
	const track = new UserTrack('u');
	const now = Date.now();
	const utterance = await track.capture(options(now, { noSpeechDeadline: now + 150 }));
	assert.equal(utterance, null);
});

test('тихий шум не считается речью', async () => {
	const track = new UserTrack('u');
	const now = Date.now();
	const captured = track.capture(options(now, { noSpeechDeadline: now + 200 }));
	for (let i = 0; i < 5; i++) {
		track.push(frame(100), now + i * 20);
	}
	assert.equal(await captured, null);
});

test('старая речь из буфера не запускает ответ', async () => {
	const track = new UserTrack('u');
	const now = Date.now();
	track.push(frame(3000), now - 600); // болтал до нажатия
	const utterance = await track.capture(options(now, { noSpeechDeadline: now + 150 }));
	assert.equal(utterance, null);
});

test('отмена прерывает захват', async () => {
	const track = new UserTrack('u');
	const controller = new AbortController();
	const now = Date.now();
	const captured = track.capture(options(now, { signal: controller.signal }));
	track.push(frame(3000), now + 20);
	controller.abort();
	assert.equal(await captured, null);
});
