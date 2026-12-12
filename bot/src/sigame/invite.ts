import { config } from '../config.js';

export interface GameAddress {
	hostUri: string;
	gameId: number;
}

type ParsedLink = { gameId: number; siHostKey: string } | { gameId: number; hostUri: string };

/**
 * Разбирает ссылку-приглашение SIGame.
 * Форматы (SIOnline, Index.tsx): `?_b123` (ключ хоста + id игры) и `?gameId=123&host=https://...`.
 */
export function parseInviteLink(link: string): ParsedLink | null {
	const trimmed = link.trim();
	const queryStart = trimmed.indexOf('?');
	if (queryStart < 0) {
		return null;
	}
	const search = trimmed.substring(queryStart);

	const short = /^\?_([a-zA-Z])(\d+)/.exec(search);
	if (short) {
		return { siHostKey: short[1], gameId: parseInt(short[2], 10) };
	}

	const params = new URLSearchParams(search);
	const gameId = params.get('gameId');
	const host = params.get('host');
	if (gameId && host && /^\d+$/.test(gameId)) {
		return { gameId: parseInt(gameId, 10), hostUri: host };
	}

	return null;
}

async function fetchJson<T>(url: string): Promise<T> {
	const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
	if (!response.ok) {
		throw new Error(`${url}: HTTP ${response.status}`);
	}
	return (await response.json()) as T;
}

let cachedServerUri: string | null = null;

/** Адрес основного сервера SIGame (тот же механизм, что в SIOnline: GameServerLocator.ts). */
export async function getServerUri(): Promise<string> {
	if (cachedServerUri) {
		return cachedServerUri;
	}
	let lastError: unknown = null;
	for (const url of config.serverDiscoveryUrls) {
		try {
			const servers = await fetchJson<{ uri: string }[]>(`${url}?r=${Math.random()}`);
			if (servers.length > 0) {
				cachedServerUri = servers[0].uri.replace(/\/$/, '');
				return cachedServerUri;
			}
		} catch (e) {
			lastError = e;
		}
	}
	throw new Error(`Не удалось найти сервер SIGame: ${String(lastError)}`);
}

export async function resolveInviteLink(link: string): Promise<GameAddress> {
	const parsed = parseInviteLink(link);
	if (!parsed) {
		throw new Error('Не понял ссылку. Нужна ссылка-приглашение вида https://sigame.vladimirkhil.com/?_b123');
	}
	if ('hostUri' in parsed) {
		return parsed;
	}
	const serverUri = await getServerUri();
	const info = await fetchJson<{ siHosts: Record<string, string> }>(`${serverUri}/api/v1/info/host`);
	const hostUri = info.siHosts?.[parsed.siHostKey];
	if (!hostUri) {
		throw new Error(`Неизвестный сервер игры «${parsed.siHostKey}» в ссылке`);
	}
	return { hostUri, gameId: parsed.gameId };
}

export async function resolvePin(pin: number): Promise<GameAddress> {
	const serverUri = await getServerUri();
	const response = await fetch(`${serverUri}/api/v1/games?pin=${pin}`, { signal: AbortSignal.timeout(10_000) });
	if (response.status === 404) {
		throw new Error('Игра с таким PIN не найдена');
	}
	if (!response.ok) {
		throw new Error(`Ошибка поиска игры по PIN: HTTP ${response.status}`);
	}
	const game = (await response.json()) as GameAddress;
	return { hostUri: game.hostUri, gameId: game.gameId };
}
