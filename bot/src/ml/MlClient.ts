/** Клиент локального ML-сервиса (ml/server.py): распознавание речи и судья. */

export interface TranscribeResult {
	text: string;
	audio_sec: number;
	processing_ms: number;
}

export interface JudgeRequest {
	answer: string;
	right: string[];
	wrong: string[];
	question: string | null;
	theme: string | null;
	spoken: boolean;
	allow_incomplete: boolean;
}

export interface JudgeResult {
	verdict: 'correct' | 'incorrect' | 'incomplete';
	heard_answer: string;
	matched: string | null;
	reason: string;
	source: string;
	latency_ms: number;
}

export class MlClient {
	constructor(private readonly baseUrl: string) {}

	async health(): Promise<Record<string, unknown>> {
		const response = await fetch(`${this.baseUrl}/health`, { signal: AbortSignal.timeout(3_000) });
		if (!response.ok) {
			throw new Error(`ML-сервис: HTTP ${response.status}`);
		}
		return (await response.json()) as Record<string, unknown>;
	}

	/** pcm — 16 кГц моно s16le. */
	async transcribe(pcm: Buffer, options: { prompt?: string; tag?: string; signal?: AbortSignal } = {}): Promise<TranscribeResult> {
		const params = new URLSearchParams({ tag: options.tag ?? 'answer' });
		if (options.prompt) {
			params.set('prompt', options.prompt);
		}
		const response = await fetch(`${this.baseUrl}/transcribe?${params}`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/octet-stream' },
			body: new Uint8Array(pcm),
			signal: combine(options.signal, 30_000),
		});
		if (!response.ok) {
			throw new Error(`Распознавание: HTTP ${response.status} ${await response.text()}`);
		}
		return (await response.json()) as TranscribeResult;
	}

	async judge(request: JudgeRequest, signal?: AbortSignal): Promise<JudgeResult> {
		const response = await fetch(`${this.baseUrl}/judge`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(request),
			signal: combine(signal, 30_000),
		});
		if (!response.ok) {
			throw new Error(`Судья: HTTP ${response.status} ${await response.text()}`);
		}
		return (await response.json()) as JudgeResult;
	}
}

function combine(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
	const timeout = AbortSignal.timeout(timeoutMs);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}
