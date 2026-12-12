import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { VoiceBasedChannel } from 'discord.js';
import { MlClient } from '../src/ml/MlClient.js';
import { GameSession } from '../src/session/GameSession.js';
import { PlayerLinks } from '../src/session/PlayerLinks.js';

const [, , url, folder] = process.argv;
const members = new Map(['Ира', 'Вася'].map((displayName, i) =>
	[String(i), { id: String(i), displayName, user: { bot: false } }] as const));
const game = new GameSession({ hostUri: 'http://localhost', gameId: 1 },
	{ members } as unknown as VoiceBasedChannel, new MlClient(url),
	new PlayerLinks(join(folder, 'links.json')), { notify() {}, onEnded() {} });

for (const [file, sign, heard] of [
	['pushkin_filler', '+', /Пушкин/i],
	['lermontov_maybe', '-', /Лермонтов/i],
] as const) {
	const pcm = readFileSync(join(folder, file));
	const sent: string[] = [];
	game.voice.captureFrom = async userId => {
		assert.equal(userId, '1');
		return { userId, pcm, endedAt: Date.now(), speechMs: pcm.length / 32 };
	};
	game.sigame.send = async message => { sent.push(message); };
	let timer: NodeJS.Timeout | undefined;
	const chat = new Promise<string>((resolve, reject) => {
		game.sigame.say = async message => resolve(message);
		timer = setTimeout(() => reject(new Error('Нет сообщения ведущего')), 35000);
	});
	try {
		game.controller.handleSystemMessage('QTYPE\nsimple\nTrue\nFalse');
		game.controller.handleSystemMessage('VALIDATION2\nВася\n🗣\n+\n-\n1\nПушкин\nЛермонтов');
		const message = await chat;
		assert.deepEqual(sent, [`ISRIGHT\n${sign}\n1`]);
		assert.match(message, heard);
		if (sign === '-') assert.doesNotMatch(message, /Пушкин/i);
		console.log(message);
	} finally {
		clearTimeout(timer);
	}
}
game.controller.dispose();
