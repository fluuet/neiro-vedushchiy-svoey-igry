import type { VoiceBasedChannel } from 'discord.js';
import { config } from '../config.js';
import { log } from '../log.js';
import type { MlClient } from '../ml/MlClient.js';
import type { GameAddress } from '../sigame/invite.js';
import { Msg, splitMessage } from '../sigame/protocol.js';
import { SIGameClient, errorText } from '../sigame/SIGameClient.js';
import {
	ShowmanController,
	type AnswerJudge,
	type Decision,
	type OralAnswerRequest,
	type TextAnswerRequest,
} from '../sigame/ShowmanController.js';
import { VoiceSession, type SpeakerUtterance } from '../voice/VoiceSession.js';
import type { CaptureOptions } from '../voice/UserTrack.js';
import type { DiscordPerson, PlayerLinks } from './PlayerLinks.js';

export interface SessionCallbacks {
	/** Сообщение в текстовый канал Discord, откуда запустили бота. */
	notify(text: string): void;
	onEnded(): void | Promise<void>;
}

/** Одна игра: бот-ведущий в SIGame + слушатель голосового канала Discord. */
export class GameSession implements AnswerJudge {
	readonly voice: VoiceSession;
	readonly sigame: SIGameClient;
	readonly controller: ShowmanController;
	private ended = false;

	constructor(
		readonly address: GameAddress,
		voiceChannel: VoiceBasedChannel,
		private readonly ml: MlClient,
		private readonly links: PlayerLinks,
		private readonly callbacks: SessionCallbacks,
	) {
		this.voice = new VoiceSession(voiceChannel);
		this.sigame = new SIGameClient(address);
		this.controller = new ShowmanController(this.sigame, this, { announce: config.announceInGameChat });
	}

	async start(password?: string | null): Promise<void> {
		await this.voice.join();
		if (this.ended) return;
		this.voice.on('disconnected', () => this.stop('бот отключён от голосового канала'));

		this.sigame.on('system', text => {
			log.debug('SIGame ←', text.replace(/\n/g, ' | ').slice(0, 200));
			this.controller.handleSystemMessage(text);
			const [type, stage] = splitMessage(text);
			if (type === Msg.GameClosed || type === Msg.Winner || (type === Msg.Stage && stage === 'After')) {
				void this.stop(type === Msg.GameClosed ? 'игра закрыта' : 'игра окончена');
			}
		});
		this.sigame.on('closed', reason => void this.stop(reason));
		this.sigame.on('reconnected', () => void this.controller.onJoined());

		await this.sigame.connectAndJoin({ userName: config.botName, password });
		if (this.ended) return;
		await this.controller.onJoined();
		log.info(`SIGame: вошёл в игру ${this.address.gameId} ведущим «${config.botName}»`);
	}

	async stop(reason: string): Promise<void> {
		if (this.ended) {
			return;
		}
		this.ended = true;
		log.info(`Сессия завершена: ${reason}`);
		this.controller.dispose();
		await this.sigame.disconnect().catch(() => undefined);
		try {
			this.voice.destroy();
			this.callbacks.notify(`Игра завершена: ${reason}.`);
		} finally {
			await this.callbacks.onEnded();
		}
	}

	/** Участники голосового канала (кроме ботов) с их именами для сопоставления с игроками SIGame. */
	discordPeople(): DiscordPerson[] {
		return [...this.voice.channel.members.values()]
			.filter(m => !m.user.bot)
			.map(m => ({
				id: m.id,
				names: [m.displayName, m.nickname, m.user.globalName, m.user.username].filter((n): n is string => !!n),
			}));
	}

	resolvePlayer(playerName: string): string | null {
		return this.links.resolve(playerName, this.discordPeople());
	}

	private displayName(userId: string): string {
		return this.voice.channel.members.get(userId)?.displayName ?? userId;
	}

	// ── AnswerJudge ─────────────────────────────────────────────────────────

	async judgeOral(request: OralAnswerRequest): Promise<Decision | null> {
		try {
			return await this.listenAndJudge(request);
		} catch (e) {
			if (request.signal.aborted) {
				return null;
			}
			log.error(`Проверка ответа ${request.playerName} не удалась:`, e);
			// Сервер сам решит только через ~55 с; лучше сразу «неверно» и дать игрокам апелляцию.
			return { isRight: false, announce: `⚠ Не смог проверить ответ ${request.playerName} (${errorText(e)}). Не засчитан — можно подать апелляцию.` };
		}
	}

	private async listenAndJudge(request: OralAnswerRequest): Promise<Decision | null> {
		const { playerName, context, signal } = request;
		if (context.right.length === 0) {
			log.warn(`Нет правильных ответов для вопроса — решение за людьми (${playerName})`);
			return null;
		}

		const pressedAt = Date.now();
		const deadline = pressedAt + config.answerTimeoutSec * 1000;
		let userId = this.resolvePlayer(playerName);

		if (!userId && !config.unknownSpeakerFallback) {
			await this.sigame.say(`🎙 Не знаю, кто в Discord игрок ${playerName}. Привяжите: /link`).catch(() => undefined);
			return null;
		}
		log.info(`🔔 ${playerName} отвечает → слушаю ${userId ? this.displayName(userId) : 'первого заговорившего'}`);

		// Discord-участники, привязанные к другим игрокам, не могут «перехватить» чужой ответ.
		const otherPlayers = new Set(
			this.controller.players
				.filter(p => p !== playerName)
				.map(p => this.resolvePlayer(p))
				.filter((id): id is string => !!id),
		);

		const pieces: Buffer[] = [];
		let since = pressedAt - config.prerollMs;
		let speechCountsFrom = pressedAt - 300;
		let lastHeard = '';

		while (!signal.aborted && Date.now() < deadline) {
			const options: CaptureOptions = {
				since,
				speechCountsFrom,
				silenceEndMs: config.silenceEndMs,
				maxUtteranceMs: config.maxUtteranceSec * 1000,
				noSpeechDeadline: deadline,
				rmsThreshold: config.speechRmsThreshold,
				signal,
			};
			const utterance: SpeakerUtterance | null = userId
				? await this.voice.captureFrom(userId, options)
				: await this.voice.captureFirstSpeaker(options, otherPlayers);
			if (signal.aborted) {
				return null;
			}
			if (!utterance) {
				break;
			}
			if (!userId) {
				userId = utterance.userId;
				log.info(`   ${playerName} = ${this.displayName(userId)} (первый заговоривший)`);
			}

			pieces.push(utterance.pcm);
			since = utterance.endedAt + 1;
			speechCountsFrom = since;

			const stt = await this.ml.transcribe(Buffer.concat(pieces), {
				prompt: context.theme ? `Викторина «Своя игра». Тема: ${context.theme}.` : undefined,
				tag: playerName,
				signal,
			});
			if (signal.aborted) {
				return null;
			}
			lastHeard = stt.text;
			const allowIncomplete = deadline - Date.now() > 3_000;
			const verdict = await this.ml.judge(
				{
					answer: stt.text,
					right: context.right,
					wrong: context.wrong,
					question: context.question,
					theme: context.theme,
					spoken: true,
					allow_incomplete: allowIncomplete,
				},
				signal,
			);
			log.info(
				`   «${stt.text}» (${stt.processing_ms} мс) → ${verdict.verdict}: ${verdict.reason} [${verdict.source}, ${verdict.latency_ms} мс]`,
			);
			if (signal.aborted) {
				return null;
			}
			if (verdict.verdict === 'incomplete') {
				continue;
			}
			return this.decision(playerName, stt.text, verdict.verdict === 'correct', verdict.matched);
		}

		if (signal.aborted) {
			return null;
		}
		return lastHeard
			? this.decision(playerName, lastHeard, false, null)
			: { isRight: false, announce: `🎙 ${playerName}: ответа не услышал` };
	}

	async judgeText(request: TextAnswerRequest): Promise<Decision | null> {
		const { playerName, answer, context, signal } = request;
		if (context.right.length === 0) {
			return null;
		}
		// Ошибку пробрасываем: без решения бота сервер сам сравнит письменный ответ с эталоном.
		const verdict = await this.ml.judge(
			{
				answer,
				right: context.right,
				wrong: context.wrong,
				question: context.question,
				theme: context.theme,
				spoken: false,
				allow_incomplete: false,
			},
			signal,
		);
		log.info(`✍ ${playerName}: «${answer}» → ${verdict.verdict}: ${verdict.reason} [${verdict.source}]`);
		return { isRight: verdict.verdict === 'correct' };
	}

	private decision(playerName: string, heard: string, isRight: boolean, matched: string | null): Decision {
		// При неверном ответе вопрос продолжается для других игроков — не раскрываем правильный ответ.
		const suffix = isRight ? `✅ верно${matched && matched !== heard ? ` (${matched})` : ''}` : '❌ неверно';
		return { isRight, announce: `🎙 ${playerName}: «${heard}» — ${suffix}` };
	}

	describe(): string {
		const players = this.controller.players.map(p => {
			const id = this.resolvePlayer(p);
			return `• ${p} → ${id ? this.displayName(id) : 'не привязан (слушаю первого заговорившего)'}`;
		});
		return [
			`Игра ${this.address.gameId}, голосовой канал «${this.voice.channel.name}».`,
			players.length ? `Игроки:\n${players.join('\n')}` : 'Игроков пока нет.',
		].join('\n');
	}
}
