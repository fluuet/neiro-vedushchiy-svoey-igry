import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseInviteLink } from '../src/sigame/invite.js';
import {
	parseAskSelectPlayer,
	parseContent2,
	parseInfo2,
	parseQuestionAnswers,
	parseValidation2,
} from '../src/sigame/protocol.js';
import { PlayerLinks, normalizeName } from '../src/session/PlayerLinks.js';
import { downmixTo16kMono, rms } from '../src/voice/audio.js';

const msg = (...lines: (string | number)[]) => lines.map(String);

test('VALIDATION2 устного ответа', () => {
	const v = parseValidation2(msg('VALIDATION2', 'Вася', '🗣', '+', '-', 2, 'Пушкин', 'А. С. Пушкин', 'Лермонтов'));
	assert.deepEqual(v, {
		playerName: 'Вася',
		answer: '🗣',
		isOral: true,
		right: ['Пушкин', 'А. С. Пушкин'],
		wrong: ['Лермонтов'],
	});
});

test('VALIDATION2 письменного ответа', () => {
	const v = parseValidation2(msg('VALIDATION2', 'Петя', 'пушкин', '+', '+', 1, 'Пушкин'));
	assert.equal(v?.isOral, false);
	assert.equal(v?.answer, 'пушкин');
	assert.deepEqual(v?.wrong, []);
});

test('QUESTION_ANSWERS', () => {
	assert.deepEqual(parseQuestionAnswers(msg('QUESTION_ANSWERS', 1, 'Да', 'Нет')), { right: ['Да'], wrong: ['Нет'] });
});

test('ASK_SELECT_PLAYER', () => {
	assert.deepEqual(parseAskSelectPlayer(msg('ASK_SELECT_PLAYER', 'Chooser', '+', '-', '+')), { reason: 'Chooser', indices: [0, 2] });
});

test('INFO2: ведущий, игроки, зрители', () => {
	const info = parseInfo2(
		msg('INFO2', 2, 'Нейроведущий', '+', '+', '+', '-', 'Вася', '+', '+', '+', '-', 'Петя', '-', '-', '+', '-', 'Зритель', '+', '+', '+', '-'),
	);
	assert.equal(info?.showman.name, 'Нейроведущий');
	assert.deepEqual(info?.players.map(p => p.name), ['Вася', 'Петя']);
	assert.equal(info?.players[1].isConnected, false);
});

test('CONTENT2: текст и медиа', () => {
	const c = parseContent2(msg('CONTENT2', 'screen', 0, '', 'text', '', 'Строка\\nдве', 'video', '', 'https://x/v.mp4'));
	assert.deepEqual(c, {
		placement: 'screen',
		items: [
			{ type: 'text', value: 'Строка\nдве' },
			{ type: 'video', value: 'https://x/v.mp4' },
		],
	});
});

test('ссылки-приглашения', () => {
	assert.deepEqual(parseInviteLink('https://sigame.vladimirkhil.com/?_b12345'), { siHostKey: 'b', gameId: 12345 });
	assert.deepEqual(parseInviteLink('https://sigame.vladimirkhil.com/?gameId=7&host=https%3A%2F%2Fh.example%2F'), {
		gameId: 7,
		hostUri: 'https://h.example/',
	});
	assert.equal(parseInviteLink('https://sigame.vladimirkhil.com/'), null);
});

test('сопоставление имён', () => {
	assert.equal(normalizeName('ⓈВася_Пупкин!'), 'васяпупкин');
	assert.equal(normalizeName('Алёна'), normalizeName('алена'));

	const links = new PlayerLinks('C:/nonexistent-dir-for-tests/links.json');
	const people = [
		{ id: '1', names: ['Вася', 'vasya_2000'] },
		{ id: '2', names: ['Петя'] },
	];
	assert.equal(links.resolve('ⓈВася', people), '1');
	assert.equal(links.resolve('Коля', people), null);
});

test('48 кГц стерео → 16 кГц моно', () => {
	const stereo = Buffer.alloc(960 * 4); // 20 мс
	for (let i = 0; i < 960; i++) {
		stereo.writeInt16LE(1000, i * 4);
		stereo.writeInt16LE(3000, i * 4 + 2);
	}
	const mono = downmixTo16kMono(stereo);
	assert.equal(mono.length, 320 * 2);
	assert.equal(mono.readInt16LE(0), 2000);
	assert.equal(Math.round(rms(mono)), 2000);
});
