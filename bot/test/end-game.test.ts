import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import type { VoiceBasedChannel } from 'discord.js';
import { GameSession } from '../src/session/GameSession.js';
import { PlayerLinks } from '../src/session/PlayerLinks.js';
import { MlClient } from '../src/ml/MlClient.js';

for (const event of ['/stop', 'WINNER\n0', 'STAGE\nAfter', 'GAME_CLOSED', 'disconnect', 'failed']) {
	test(`Освобождение сессии ровно один раз после ${event}`, async () => {
		let released = 0;
		const game = new GameSession({ hostUri: 'http://localhost', gameId: 1 },
			{} as VoiceBasedChannel, new MlClient('http://localhost'), new PlayerLinks('unused.json'),
			{ notify() {}, onEnded() { released++; } });
		game.voice.join = async () => {};
		game.sigame.connectAndJoin = async () => {
			if (event === 'failed') throw new Error('failed');
		};
		if (event === 'failed') {
			await assert.rejects(game.start(), /failed/);
			await game.stop('failed');
		} else {
			await game.start();
			game.sigame.emit('system', 'STOP', '@');
			await setImmediate();
			assert.equal(released, 0);
			if (event === '/stop') await game.stop(event);
			else if (event === 'disconnect') game.voice.emit('disconnected');
			else game.sigame.emit('system', event, '@');
		}
		await setImmediate();
		assert.equal(released, 1);
		await game.stop('duplicate');
		assert.equal(released, 1);
	});
}
