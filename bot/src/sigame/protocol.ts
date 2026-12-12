/**
 * Текстовый протокол SIGame: сообщение — строки, разделённые '\n'; первая строка — тип.
 * Форматы сверены с исходниками SI (SICore/GameController.cs, GameActions.cs) и SIOnline (messageProcessor.ts).
 */

export const Msg = {
	// Сервер → ведущему
	QuestionAnswers: 'QUESTION_ANSWERS',
	Validation2: 'VALIDATION2',
	AskValidate: 'ASK_VALIDATE',
	AskSelectPlayer: 'ASK_SELECT_PLAYER',
	Cancel: 'CANCEL',
	// Сервер → всем
	Info2: 'INFO2',
	Connected: 'CONNECTED',
	Disconnected: 'DISCONNECTED',
	Config: 'CONFIG',
	/** ROUND_THEMES2 \n playMode \n theme... */
	RoundThemes2: 'ROUND_THEMES2',
	/** THEME(2) \n name \n ... — тема, играемая без выбора с табло (например, финал). */
	Theme: 'THEME',
	Theme2: 'THEME2',
	/** CHOICE \n themeIndex \n questionIndex \n price */
	Choice: 'CHOICE',
	QType: 'QTYPE',
	Content2: 'CONTENT2',
	ContentAppend: 'CONTENT_APPEND',
	RightAnswer: 'RIGHTANSWER',
	Stop: 'STOP',
	Stage: 'STAGE',
	GameClosed: 'GAME_CLOSED',
	Winner: 'WINNER',
	// Ведущий → серверу
	IsRight: 'ISRIGHT',
	Validate: 'VALIDATE',
	SelectPlayer: 'SELECT_PLAYER',
	Ready: 'READY',
	Info: 'INFO',
	Atom: 'ATOM',
} as const;

/** Такой «ответ» приходит в VALIDATION2, когда игрок отвечает голосом. */
export const ORAL_ANSWER_MARK = '🗣';

export function splitMessage(text: string): string[] {
	return text.split('\n');
}

export function buildMessage(...args: (string | number)[]): string {
	return args.map(String).join('\n');
}

export function unescapeNewLines(text: string): string {
	return text.replace(/\\n/g, '\n').replace(/\\\\/g, '\\');
}

export interface Answers {
	right: string[];
	wrong: string[];
}

/** QUESTION_ANSWERS \n <rightCount> \n right... \n wrong... */
export function parseQuestionAnswers(args: string[]): Answers | null {
	if (args.length < 3) {
		return null;
	}
	const rightCount = Math.min(parseInt(args[1], 10), args.length - 2);
	return {
		right: args.slice(2, 2 + rightCount),
		wrong: args.slice(2 + rightCount),
	};
}

export interface Validation extends Answers {
	playerName: string;
	answer: string;
	isOral: boolean;
}

/** VALIDATION2 \n name \n answer \n checkingRight(+/-) \n allowPriceMods(+/-) \n rightCount \n right... \n wrong... */
export function parseValidation2(args: string[]): Validation | null {
	if (args.length < 6) {
		return null;
	}
	const rightCount = Math.min(parseInt(args[5], 10), args.length - 6);
	return {
		playerName: args[1],
		answer: args[2],
		isOral: args[2] === ORAL_ANSWER_MARK,
		right: args.slice(6, 6 + rightCount),
		wrong: args.slice(6 + rightCount),
	};
}

/** ASK_VALIDATE \n playerIndex \n answer \n allowPriceMods */
export function parseAskValidate(args: string[]): { playerIndex: number; answer: string } | null {
	if (args.length < 3) {
		return null;
	}
	return { playerIndex: parseInt(args[1], 10), answer: args[2] };
}

/** ASK_SELECT_PLAYER \n reason \n (+|-) для каждого игрока */
export function parseAskSelectPlayer(args: string[]): { reason: string; indices: number[] } | null {
	if (args.length < 3) {
		return null;
	}
	const indices: number[] = [];
	for (let i = 2; i < args.length; i++) {
		if (args[i] === '+') {
			indices.push(i - 2);
		}
	}
	return { reason: args[1], indices };
}

export interface PersonInfo {
	name: string;
	isConnected: boolean;
	isHuman: boolean;
}

/** INFO2 \n playersCount \n (name, isMale, isConnected, isHuman, isReady) × (ведущий + игроки + зрители) */
export function parseInfo2(args: string[]): { showman: PersonInfo; players: PersonInfo[] } | null {
	if (args.length < 7) {
		return null;
	}
	const playersCount = parseInt(args[1], 10);
	const read = (offset: number): PersonInfo => ({
		name: args[offset],
		isConnected: args[offset + 2] === '+',
		isHuman: args[offset + 3] === '+',
	});
	const showman = read(2);
	const players: PersonInfo[] = [];
	for (let i = 0; i < playersCount && 7 + i * 5 + 4 < args.length; i++) {
		players.push(read(7 + i * 5));
	}
	return { showman, players };
}

export interface ContentItem {
	type: string;
	value: string;
}

/** CONTENT2 \n placement \n layoutId \n label \n (type \n effects \n value)* */
export function parseContent2(args: string[]): { placement: string; items: ContentItem[] } | null {
	if (args.length < 7) {
		return null;
	}
	const items: ContentItem[] = [];
	for (let i = 4; i + 2 < args.length; i += 3) {
		const type = args[i];
		const value = args[i + 2];
		items.push({ type, value: type === 'text' ? unescapeNewLines(value) : value });
	}
	return { placement: args[1], items };
}

/** Медиа, окончание которого сервер ждёт от каждого человека, включая ведущего. */
export const MEDIA_TYPES = new Set(['audio', 'video', 'html']);

/** Причины выбора игрока, в которых решает только ведущий (в остальных — сами игроки). */
export const SHOWMAN_SELECT_REASONS = new Set(['Chooser', 'Staker', 'Deleter']);

/** Фиксированные ответы JoinGame2 с понятным пользователю объяснением. */
export const JOIN_ERRORS: Record<string, string> = {
	GameNotFound: 'игра не найдена (проверьте ссылку; игра могла закончиться)',
	PlaceIsOccupied: 'место ведущего уже занято. Создайте игру с ведущим-человеком и сами сядьте игроком',
	InvalidRole: 'в этой игре нельзя стать ведущим. Создайте игру с ведущим-человеком',
	ForbiddenRole: 'в этой игре нельзя стать ведущим. Создайте игру с ведущим-человеком',
	NameIsOccupied: 'имя бота уже занято в этой игре (поменяйте SIGAME_BOT_NAME)',
	WrongPassword: 'неверный пароль игры',
	Forbidden: 'доступ в игру запрещён (бот забанен?)',
	InvalidUserName: 'недопустимое имя бота (поменяйте SIGAME_BOT_NAME)',
	FreePlaceNotFound: 'нет свободного места',
	PositionNotFound: 'нет свободного места ведущего',
};
