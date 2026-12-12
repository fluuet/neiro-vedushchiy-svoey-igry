import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	ShowmanController,
	type AnswerJudge,
	type Decision,
	type OralAnswerRequest,
	type TextAnswerRequest,
} from '../src/sigame/ShowmanController.js';

class FakeTransport {
	sent: string[] = [];
	said: string[] = [];
	async send(text: string) {
		this.sent.push(text.replace(/\n/g, '|'));
	}
	async say(text: string) {
		this.said.push(text);
	}
}

const tick = () => new Promise(r => setTimeout(r, 10));
const m = (...lines: (string | number)[]) => lines.join('\n');

function setup(judge: Partial<AnswerJudge>) {
	const transport = new FakeTransport();
	const full: AnswerJudge = {
		judgeOral: async () => null,
		judgeText: async () => null,
		...judge,
	};
	const controller = new ShowmanController(transport, full, { announce: true });
	return { transport, controller };
}

test('устный ответ: контекст вопроса → судья → ISRIGHT и сообщение в чат', async () => {
	let seen: OralAnswerRequest | null = null;
	const { transport, controller } = setup({
		judgeOral: async req => {
			seen = req;
			return { isRight: true, announce: '🎙 Вася: «Пушкин» — ✅ верно' };
		},
	});

	controller.handleSystemMessage(m('ROUND_THEMES2', 'OneByOne', 'Поэты', 'Реки'));
	controller.handleSystemMessage(m('CHOICE', 0, 2, 300));
	controller.handleSystemMessage(m('QTYPE', 'simple', 'True', 'False'));
	controller.handleSystemMessage(m('QUESTION_ANSWERS', 1, 'Пушкин', 'Лермонтов'));
	controller.handleSystemMessage(m('CONTENT2', 'screen', 0, '', 'text', '', 'Автор «Онегина»'));
	controller.handleSystemMessage(m('VALIDATION2', 'Вася', '🗣', '+', '-', 1, 'Пушкин', 'Лермонтов'));
	await tick();

	assert.deepEqual(seen!.context, { theme: 'Поэты', question: 'Автор «Онегина»', right: ['Пушкин'], wrong: ['Лермонтов'] });
	assert.deepEqual(transport.sent, ['ISRIGHT|+|1']);
	assert.deepEqual(transport.said, ['🎙 Вася: «Пушкин» — ✅ верно']);
});

test('CANCEL от сервера отменяет прослушивание, ISRIGHT не отправляется', async () => {
	let resolveJudge!: (d: Decision | null) => void;
	let aborted = false;
	const { transport, controller } = setup({
		judgeOral: req =>
			new Promise(resolve => {
				req.signal.addEventListener('abort', () => (aborted = true));
				resolveJudge = resolve;
			}),
	});

	controller.handleSystemMessage(m('VALIDATION2', 'Вася', '🗣', '+', '-', 1, 'Пушкин'));
	controller.handleSystemMessage('CANCEL');
	resolveJudge({ isRight: true });
	await tick();

	assert.equal(aborted, true);
	assert.deepEqual(transport.sent, []);
});

test('письменные ответы: ASK_VALIDATE → VALIDATE', async () => {
	const { transport, controller } = setup({
		judgeText: async (req: TextAnswerRequest) => ({ isRight: req.answer === 'пушкин' }),
	});
	controller.handleSystemMessage(m('INFO2', 2, 'Бот', '+', '+', '+', '-', 'Вася', '+', '+', '+', '-', 'Петя', '+', '+', '+', '-'));
	controller.handleSystemMessage(m('QUESTION_ANSWERS', 1, 'Пушкин'));
	controller.handleSystemMessage(m('ASK_VALIDATE', 0, 'пушкин', '-'));
	controller.handleSystemMessage(m('ASK_VALIDATE', 1, 'гоголь', '-'));
	await tick();

	assert.deepEqual(transport.sent.sort(), ['VALIDATE|гоголь|-|1', 'VALIDATE|пушкин|+|1']);
});

test('ведущий выбирает начинающего, но не отвечающего за игрока', async () => {
	const { transport, controller } = setup({});
	controller.handleSystemMessage(m('ASK_SELECT_PLAYER', 'Chooser', '-', '+', '-'));
	controller.handleSystemMessage(m('ASK_SELECT_PLAYER', 'Answerer', '+', '+', '+'));
	await tick();
	assert.deepEqual(transport.sent, ['SELECT_PLAYER|1']);
});

test('медиа в вопросе сразу помечается просмотренным', async () => {
	const { transport, controller } = setup({});
	controller.handleSystemMessage(m('CONTENT2', 'screen', 0, '', 'video', '', 'https://x/v.mp4'));
	controller.handleSystemMessage(m('CONTENT2', 'background', 0, '', 'audio', '', 'https://x/a.mp3'));
	await tick();
	assert.deepEqual(transport.sent, ['ATOM|video|https://x/v.mp4', 'ATOM|audio|https://x/a.mp3']);
});

test('после входа: запрос состава игры и готовность', async () => {
	const { transport, controller } = setup({});
	await controller.onJoined();
	assert.deepEqual(transport.sent, ['INFO', 'READY|+']);
});
