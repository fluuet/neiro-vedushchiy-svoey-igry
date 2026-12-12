import { EventEmitter } from 'node:events';
import {
	EndBehaviorType,
	VoiceConnectionStatus,
	entersState,
	joinVoiceChannel,
	type VoiceConnection,
} from '@discordjs/voice';
import type { VoiceBasedChannel } from 'discord.js';
import OpusScript from 'opusscript';
import { log } from '../log.js';
import { DISCORD_CHANNELS, DISCORD_SAMPLE_RATE, downmixTo16kMono } from './audio.js';
import { UserTrack, type CaptureOptions, type Utterance } from './UserTrack.js';

export interface SpeakerUtterance extends Utterance {
	userId: string;
}

/**
 * Голосовой канал Discord: бот сидит в канале (с выключенным микрофоном) и получает
 * отдельный аудиопоток от каждого участника — поэтому чужие голоса не мешают распознаванию.
 */
export class VoiceSession extends EventEmitter<{ track: [UserTrack]; disconnected: [] }> {
	private readonly tracks = new Map<string, UserTrack>();
	private connection: VoiceConnection | null = null;

	constructor(readonly channel: VoiceBasedChannel) {
		super();
	}

	async join(): Promise<void> {
		const connection = joinVoiceChannel({
			channelId: this.channel.id,
			guildId: this.channel.guild.id,
			adapterCreator: this.channel.guild.voiceAdapterCreator,
			selfDeaf: false,
			selfMute: true,
		});
		this.connection = connection;

		connection.on('stateChange', (_old, state) => {
			if (state.status === VoiceConnectionStatus.Disconnected) {
				// Discord иногда переносит соединение на другой сервер; даём 5 с на восстановление.
				Promise.race([
					entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
					entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
				]).catch(() => {
					log.warn('Голос: соединение с Discord потеряно');
					connection.destroy();
					this.emit('disconnected');
				});
			}
		});
		connection.on('error', e => log.error('Голос:', e));

		await entersState(connection, VoiceConnectionStatus.Ready, 20_000);
		connection.receiver.speaking.on('start', userId => this.ensureSubscribed(userId));
		log.info(`Голос: подключён к каналу «${this.channel.name}»`);
	}

	private ensureSubscribed(userId: string): void {
		if (this.tracks.has(userId) || !this.connection) {
			return;
		}
		const member = this.channel.guild.members.cache.get(userId);
		if (member?.user.bot) {
			return;
		}

		const track = new UserTrack(userId);
		this.tracks.set(userId, track);

		const decoder = new OpusScript(DISCORD_SAMPLE_RATE, DISCORD_CHANNELS, OpusScript.Application.AUDIO);
		const stream = this.connection.receiver.subscribe(userId, { end: { behavior: EndBehaviorType.Manual } });
		stream.on('data', (packet: Buffer) => {
			try {
				const pcm = Buffer.from(decoder.decode(packet));
				track.push(downmixTo16kMono(pcm));
			} catch {
				// Битый или служебный пакет — пропускаем.
			}
		});
		stream.on('error', e => log.warn(`Голос: поток ${userId}:`, e.message));
		stream.on('close', () => {
			this.tracks.delete(userId);
			decoder.delete();
		});

		log.debug(`Голос: слушаю ${member?.displayName ?? userId}`);
		this.emit('track', track);
	}

	/** Захват фразы конкретного участника. */
	async captureFrom(userId: string, options: CaptureOptions): Promise<SpeakerUtterance | null> {
		let track = this.tracks.get(userId);
		if (!track) {
			// Участник ещё ни разу не говорил — создадим дорожку заранее, чтобы не потерять начало ответа.
			this.ensureSubscribed(userId);
			track = this.tracks.get(userId);
		}
		if (!track) {
			return null;
		}
		const utterance = await track.capture(options);
		return utterance ? { ...utterance, userId } : null;
	}

	/** Захват фразы того, кто заговорит первым (если игрок SIGame не привязан к Discord). */
	captureFirstSpeaker(options: CaptureOptions, exclude: Set<string> = new Set()): Promise<SpeakerUtterance | null> {
		if (options.signal.aborted) {
			return Promise.resolve(null);
		}
		return new Promise(resolve => {
			const captures = new Map<string, AbortController>();
			let winner: string | null = null;
			let done = false;

			const finish = (result: SpeakerUtterance | null) => {
				if (done) {
					return;
				}
				done = true;
				this.off('track', start);
				options.signal.removeEventListener('abort', onParentAbort);
				clearTimeout(idleTimer);
				for (const controller of captures.values()) {
					controller.abort();
				}
				resolve(result);
			};

			const start = (track: UserTrack) => {
				if (done || exclude.has(track.userId) || captures.has(track.userId)) {
					return;
				}
				const controller = new AbortController();
				captures.set(track.userId, controller);
				const onSpeechStart = () => {
					if (winner !== null) {
						return;
					}
					winner = track.userId;
					// Остальных больше не слушаем.
					for (const [userId, other] of captures) {
						if (userId !== winner) {
							other.abort();
						}
					}
				};
				void track.capture({ ...options, signal: controller.signal }, onSpeechStart).then(utterance => {
					captures.delete(track.userId);
					if (winner === track.userId) {
						finish(utterance ? { ...utterance, userId: track.userId } : null);
					} else if (winner === null && captures.size === 0 && Date.now() >= options.noSpeechDeadline) {
						finish(null);
					}
				});
			};

			const onParentAbort = () => finish(null);
			options.signal.addEventListener('abort', onParentAbort, { once: true });
			// Страховка: никто не заговорил (или в канале ещё не было ни одной дорожки) до дедлайна.
			const idleTimer = setTimeout(() => {
				if (winner === null) {
					finish(null);
				}
			}, Math.max(0, options.noSpeechDeadline - Date.now()) + 100);

			this.on('track', start);
			for (const track of this.tracks.values()) {
				start(track);
			}
		});
	}

	get listeningTo(): string[] {
		return [...this.tracks.keys()];
	}

	destroy(): void {
		if (this.connection && this.connection.state.status !== VoiceConnectionStatus.Destroyed) {
			this.connection.destroy();
		}
		this.connection = null;
		this.tracks.clear();
	}
}
