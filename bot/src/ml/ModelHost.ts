import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ROOT_DIR } from '../config.js';
import { log } from '../log.js';
import type { MlClient } from './MlClient.js';

// Один процесс для всех активных игр. Закрытие stdin завершает его даже при выходе Node.
export class ModelHost {
	private queue = Promise.resolve();
	private readonly users = new Set<object>();
	private shutdown?: () => Promise<void>;

	constructor(private ml: MlClient, private python = process.env.BOT_ML_PYTHON) {}

	private serialize(task: () => Promise<void>) {
		const next = this.queue.then(task);
		this.queue = next.catch(() => {});
		return next;
	}

	acquire(owner: object) {
		this.users.add(owner);
		return this.serialize(async () => {
			if (!this.users.has(owner)) return;
			if (!this.shutdown && this.python) {
				await this.launch(this.python);
			} else {
				await this.ml.health();
			}
		});
	}

	release(owner: object) {
		this.users.delete(owner);
		return this.serialize(async () => {
			if (!this.users.size && this.shutdown) await this.shutdown();
		});
	}

	private async launch(python: string) {
		if (await this.ml.health().catch(() => null)) throw new Error('Порт ML уже занят другим сервисом');
		const workerId = randomUUID();
		const child = spawn(python, ['server.py', '--managed'], {
			env: { ...process.env, ML_WORKER_ID: workerId },
			cwd: resolve(ROOT_DIR, 'ml'), windowsHide: true, stdio: ['pipe', 'inherit', 'inherit'],
		});
		let exited = false;
		const closed = new Promise<void>(done => {
			child.once('error', e => log.error('ML:', e));
			child.once('close', code => {
				exited = true;
				this.shutdown = undefined;
				if (code !== 0) log.warn(`ML завершился с кодом ${code}`);
				done();
			});
		});
		this.shutdown = async () => {
			child.stdin.end();
			await closed;
		};
		const deadline = Date.now() + 180_000;
		while (!exited && Date.now() < deadline) {
			const health = await this.ml.health().catch(() => null);
			if (health) {
				if (health.worker_id !== workerId) {
					await this.shutdown?.();
					throw new Error('Порт ML уже занят другим сервисом');
				}
				log.info(`Whisper: ${health.device}, судья: ${health.judge_backend}`);
				if (health.judge_warmup_ok === false) log.warn('Судья не прогрет, возможен переход на запасные правила');
				return;
			}
			await delay(350);
		}
		await this.shutdown?.();
		throw new Error('Запуск ML-сервиса прерван. Проверьте журнал ведущего.');
	}
}
