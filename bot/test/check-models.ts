import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { config } from '../src/config.js';
import { ModelHost } from '../src/ml/ModelHost.js';
import { MlClient } from '../src/ml/MlClient.js';

assert(process.env.BOT_ML_PYTHON);
const ml = new MlClient(config.mlUrl);
const host = new ModelHost(ml);
const a = {}, b = {};
function memory() {
	console.log(execFileSync('nvidia-smi', ['--query-gpu=memory.used', '--format=csv,noheader'], {encoding:'utf8'}).trim());
}
async function loaded() {
	const r = await fetch('http://127.0.0.1:11434/api/ps');
	assert(r.ok);
	return (await r.json() as {models: {name:string}[]}).models.some(m => m.name === 'qwen3:8b');
}

memory();
for (let i=0; i<2; i++) {
	try {
		await Promise.all([host.acquire(a), host.acquire(b)]);
		const health = await ml.health();
		assert.equal(health.device, 'cuda');
		assert.equal(health.judge_warmup_ok, true);
		await host.release(a);
		assert.equal((await ml.health()).worker_id, health.worker_id);
		assert(await loaded());
		memory();
	} finally {
		await host.release(a);
		await host.release(b);
	}
	await assert.rejects(ml.health());
	for (let j=0; j<40 && await loaded(); j++) await delay(250);
	assert(!await loaded());
	await delay(1000);
	memory();
}
