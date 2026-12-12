import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** Имя для сравнения: без префикса Ⓢ (Steam/аккаунт SIGame), регистра, ё и не-буквенных символов. */
export function normalizeName(name: string): string {
	return name
		.replace(/^Ⓢ/, '')
		.toLowerCase()
		.replace(/ё/g, 'е')
		.replace(/[^\p{L}\p{N}]+/gu, '');
}

export interface DiscordPerson {
	id: string;
	names: string[];
}

/**
 * Привязка игроков SIGame к участникам Discord.
 * Явные привязки (/link) хранятся в data/links.json; без привязки ищем совпадение имён в голосовом канале.
 */
export class PlayerLinks {
	private links: Record<string, string> = {};

	constructor(private readonly filePath: string) {
		try {
			this.links = JSON.parse(readFileSync(filePath, 'utf-8')) as Record<string, string>;
		} catch {
			this.links = {};
		}
	}

	link(sigameName: string, discordUserId: string): void {
		this.links[normalizeName(sigameName)] = discordUserId;
		this.save();
	}

	unlink(sigameName: string): boolean {
		const key = normalizeName(sigameName);
		if (!(key in this.links)) {
			return false;
		}
		delete this.links[key];
		this.save();
		return true;
	}

	/** Discord-участник для игрока SIGame: сначала явная привязка, потом точное совпадение имени. */
	resolve(sigameName: string, candidates: DiscordPerson[]): string | null {
		const key = normalizeName(sigameName);
		const linked = this.links[key];
		if (linked) {
			return linked;
		}
		if (!key) {
			return null;
		}
		const matches = candidates.filter(c => c.names.some(n => normalizeName(n) === key));
		return matches.length === 1 ? matches[0].id : null;
	}

	entries(): [string, string][] {
		return Object.entries(this.links);
	}

	private save(): void {
		mkdirSync(dirname(this.filePath), { recursive: true });
		writeFileSync(this.filePath, JSON.stringify(this.links, null, 2), 'utf-8');
	}
}
