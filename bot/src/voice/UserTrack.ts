import { EventEmitter } from 'node:events';
import { FRAME_MS, TARGET_SAMPLE_RATE, rms } from './audio.js';

export interface Frame {
	/** Время прихода кадра (мс, Date.now()). */
	t: number;
	/** 20 мс звука: 16 кГц моно s16le. */
	pcm: Buffer;
	rms: number;
}

export interface CaptureOptions {
	/** С какого момента брать звук (включая буфер прошлого). */
	since: number;
	/** Речь в кадрах раньше этого момента не запускает ответ (это «хвост» из буфера). */
	speechCountsFrom: number;
	silenceEndMs: number;
	maxUtteranceMs: number;
	/** Если речь так и не началась к этому моменту — вернуть null. */
	noSpeechDeadline: number;
	rmsThreshold: number;
	signal: AbortSignal;
}

export interface Utterance {
	pcm: Buffer;
	/** Момент последнего взятого кадра: следующий захват продолжит с него. */
	endedAt: number;
	speechMs: number;
}

const HISTORY_MS = 30_000;
const MAX_GAP_FILL_MS = 300;
const TICK_MS = 50;
const BYTES_PER_MS = (TARGET_SAMPLE_RATE * 2) / 1000;

/** Звук одного участника голосового канала: буфер последних 30 секунд + захват фразы до паузы. */
export class UserTrack extends EventEmitter<{ frame: [Frame] }> {
	private readonly history: Frame[] = [];

	constructor(readonly userId: string) {
		super();
		this.setMaxListeners(50);
	}

	push(pcm16kMono: Buffer, t = Date.now()): void {
		const frame: Frame = { t, pcm: pcm16kMono, rms: rms(pcm16kMono) };
		this.history.push(frame);
		while (this.history.length > 0 && this.history[0].t < t - HISTORY_MS) {
			this.history.shift();
		}
		this.emit('frame', frame);
	}

	/**
	 * Захватывает одну фразу: звук с `since`, пока после начала речи не наступит пауза `silenceEndMs`.
	 * `onSpeechStart` вызывается, когда участник заговорил, — для выбора «первого заговорившего».
	 */
	capture(options: CaptureOptions, onSpeechStart?: () => void): Promise<Utterance | null> {
		return new Promise(resolve => {
			const chunks: Buffer[] = [];
			let lastFrameEnd: number | null = null;
			let speechStartedAt: number | null = null;
			let lastSpeechAt = 0;
			let lastTakenAt = options.since;
			let done = false;

			const append = (frame: Frame) => {
				if (lastFrameEnd !== null) {
					// Discord не присылает пакеты в тишине: заполняем разрыв тишиной, чтобы не склеивать слова.
					const gap = Math.min(frame.t - FRAME_MS - lastFrameEnd, MAX_GAP_FILL_MS);
					if (gap > FRAME_MS) {
						chunks.push(Buffer.alloc(Math.round(gap * BYTES_PER_MS)));
					}
				}
				chunks.push(frame.pcm);
				lastFrameEnd = frame.t;
				lastTakenAt = frame.t;

				if (frame.rms >= options.rmsThreshold && frame.t >= options.speechCountsFrom) {
					if (speechStartedAt === null) {
						speechStartedAt = frame.t;
						onSpeechStart?.();
					}
					lastSpeechAt = frame.t;
				}
			};

			const finish = (hasSpeech: boolean) => {
				if (done) {
					return;
				}
				done = true;
				this.off('frame', onFrame);
				clearInterval(timer);
				options.signal.removeEventListener('abort', onAbort);
				if (!hasSpeech || speechStartedAt === null) {
					resolve(null);
					return;
				}
				resolve({ pcm: Buffer.concat(chunks), endedAt: lastTakenAt, speechMs: lastSpeechAt - speechStartedAt + FRAME_MS });
			};

			const onFrame = (frame: Frame) => {
				append(frame);
				check();
			};

			const check = () => {
				const now = Date.now();
				if (speechStartedAt !== null) {
					if (now - lastSpeechAt >= options.silenceEndMs || now - speechStartedAt >= options.maxUtteranceMs) {
						finish(true);
					}
				} else if (now >= options.noSpeechDeadline) {
					finish(false);
				}
			};

			const onAbort = () => finish(false);

			if (options.signal.aborted) {
				resolve(null);
				return;
			}

			for (const frame of this.history) {
				if (frame.t >= options.since) {
					append(frame);
				}
			}
			this.on('frame', onFrame);
			options.signal.addEventListener('abort', onAbort);
			const timer = setInterval(check, TICK_MS);
			check();
		});
	}
}
