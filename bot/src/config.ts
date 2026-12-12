import { config as loadEnv } from 'dotenv';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

loadEnv({ path: resolve(ROOT_DIR, '.env'), quiet: true });

function env(name: string, fallback: string): string {
	const value = process.env[name]?.trim();
	return value ? value : fallback;
}

function num(name: string, fallback: number): number {
	const value = Number(env(name, String(fallback)));
	if (!Number.isFinite(value)) {
		throw new Error(`${name} должно быть числом`);
	}
	return value;
}

function bool(name: string, fallback: boolean): boolean {
	const value = env(name, '').toLowerCase();
	return value ? ['1', 'true', 'yes', 'on', 'да'].includes(value) : fallback;
}

export const config = {
	discordToken: env('DISCORD_TOKEN', ''),
	/** Сервер Discord для мгновенной регистрации команд. Без него команды регистрируются глобально (до часа). */
	discordGuildId: env('DISCORD_GUILD_ID', ''),

	/** Имя бота в игре SIGame. */
	botName: env('SIGAME_BOT_NAME', 'Нейроведущий'),
	serverDiscoveryUrls: [
		'https://server2.vladimirkhil.com/api/si/servers/',
		'https://vladimirkhil.com/api/si/servers',
	],

	mlUrl: env('ML_URL', 'http://127.0.0.1:8765'),

	/** Сколько ждать ответа игрока после нажатия кнопки. У сервера 25 с на ответ + 30 с на решение ведущего. */
	answerTimeoutSec: num('ANSWER_TIMEOUT_SEC', 20),
	/** Пауза в речи, после которой ответ считается законченным. */
	silenceEndMs: num('SILENCE_END_MS', 1200),
	/** Сколько звука до нажатия кнопки захватить (игрок часто начинает говорить сразу). */
	prerollMs: num('PREROLL_MS', 700),
	/** Максимальная длина одного фрагмента ответа. */
	maxUtteranceSec: num('MAX_UTTERANCE_SEC', 12),
	/** Порог громкости (RMS, 0..32767), выше которого считаем, что игрок говорит. */
	speechRmsThreshold: num('SPEECH_RMS_THRESHOLD', 500),
	/** Если игрок SIGame не привязан к Discord, слушать первого заговорившего. */
	unknownSpeakerFallback: bool('UNKNOWN_SPEAKER_FALLBACK', true),
	/** Писать в чат игры, что услышал бот и какое решение принял. */
	announceInGameChat: bool('ANNOUNCE_IN_GAME_CHAT', true),

	dataDir: resolve(ROOT_DIR, 'data'),
};
