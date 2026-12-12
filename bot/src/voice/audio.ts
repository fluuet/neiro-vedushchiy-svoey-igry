/** Discord отдаёт Opus 48 кГц стерео, кадрами по 20 мс. Whisper ждёт 16 кГц моно. */
export const DISCORD_SAMPLE_RATE = 48000;
export const DISCORD_CHANNELS = 2;
export const FRAME_MS = 20;
export const TARGET_SAMPLE_RATE = 16000;

/** Стерео 48 кГц (s16le) → моно 16 кГц (s16le): сведение каналов и усреднение по 3 отсчёта. */
export function downmixTo16kMono(pcm48kStereo: Buffer): Buffer {
	const frames = Math.floor(pcm48kStereo.length / 4);
	const outSamples = Math.floor(frames / 3);
	const out = Buffer.alloc(outSamples * 2);
	for (let i = 0; i < outSamples; i++) {
		let sum = 0;
		for (let k = 0; k < 3; k++) {
			const offset = (i * 3 + k) * 4;
			sum += pcm48kStereo.readInt16LE(offset) + pcm48kStereo.readInt16LE(offset + 2);
		}
		out.writeInt16LE(Math.round(sum / 6), i * 2);
	}
	return out;
}

/** Среднеквадратичная громкость кадра s16le (0..32767). */
export function rms(pcm: Buffer): number {
	const samples = Math.floor(pcm.length / 2);
	if (samples === 0) {
		return 0;
	}
	let sum = 0;
	for (let i = 0; i < samples; i++) {
		const v = pcm.readInt16LE(i * 2);
		sum += v * v;
	}
	return Math.sqrt(sum / samples);
}
