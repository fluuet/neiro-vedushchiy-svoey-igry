import { log } from '../log.js';
import {
	MEDIA_TYPES,
	Msg,
	SHOWMAN_SELECT_REASONS,
	buildMessage,
	parseAskSelectPlayer,
	parseAskValidate,
	parseContent2,
	parseInfo2,
	parseQuestionAnswers,
	parseValidation2,
	splitMessage,
} from './protocol.js';

export interface GameTransport {
	send(text: string): Promise<void>;
	say(text: string): Promise<void>;
}

export interface QuestionContext {
	theme: string | null;
	question: string | null;
	right: string[];
	wrong: string[];
}

export interface Decision {
	isRight: boolean;
	/** Что написать в чат игры (например, «🎙 Услышал: …»). */
	announce?: string;
}

export interface OralAnswerRequest {
	playerName: string;
	context: QuestionContext;
	signal: AbortSignal;
}

export interface TextAnswerRequest {
	playerName: string;
	answer: string;
	context: QuestionContext;
	signal: AbortSignal;
}

/** Решения принимает внешний «судья» (голос + нейросеть); контроллер отвечает только за протокол. */
export interface AnswerJudge {
	/** Вернуть null, если решение принять не удалось (например, отменено). */
	judgeOral(request: OralAnswerRequest): Promise<Decision | null>;
	judgeText(request: TextAnswerRequest): Promise<Decision | null>;
}

/**
 * Логика ведущего поверх протокола SIGame.
 *
 * Устная игра: игрок нажал кнопку → сервер присылает ведущему VALIDATION2 с ответом «🗣»
 * и списками ответов → судья слушает игрока → ведущий отвечает ISRIGHT +/-.
 * Письменные ответы (вопросы «для всех», финал) приходят текстом через ASK_VALIDATE / VALIDATION2.
 */
export class ShowmanController {
	players: string[] = [];
	private themes: string[] = [];
	private context: QuestionContext = { theme: null, question: null, right: [], wrong: [] };
	/** Текст вопроса собираем только между выбором вопроса и показом правильного ответа. */
	private questionTextLocked = true;
	/** Текущая проверка через VALIDATION2 (одна за раз: ISRIGHT относится к текущему отвечающему). */
	private pending: AbortController | null = null;
	/** Досрочные проверки письменных ответов (ASK_VALIDATE), их может быть несколько. */
	private readonly pendingValidations = new Set<AbortController>();
	private infoRequestTimer: NodeJS.Timeout | null = null;

	constructor(
		private readonly transport: GameTransport,
		private readonly judge: AnswerJudge,
		private readonly options: { announce: boolean },
	) {}

	get currentContext(): QuestionContext {
		return this.context;
	}

	/** Вызывается сразу после входа в игру. */
	async onJoined(): Promise<void> {
		await this.transport.send(buildMessage(Msg.Info));
		// Готовность ведущего нужна, чтобы игра могла стартовать, когда все нажмут «Готов».
		await this.transport.send(buildMessage(Msg.Ready, '+'));
	}

	handleSystemMessage(text: string): void {
		const args = splitMessage(text);
		switch (args[0]) {
			case Msg.Info2: {
				const info = parseInfo2(args);
				if (info) {
					this.players = info.players.map(p => p.name);
				}
				break;
			}

			case Msg.Connected:
			case Msg.Disconnected:
			case Msg.Config:
				this.requestInfoSoon();
				break;

			case Msg.RoundThemes2:
				this.themes = args.slice(2);
				break;

			case Msg.Theme:
			case Msg.Theme2:
				// Тема финала и тем, играемых без выбора с табло.
				if (args[1]) {
					this.context.theme = args[1];
				}
				break;

			case Msg.Choice: {
				const themeIndex = parseInt(args[1], 10);
				this.startQuestion(this.themes[themeIndex] ?? null);
				break;
			}

			case Msg.QType:
				// Для вопросов без выбора (финал, «для всех» в некоторых раундах) CHOICE может не прийти.
				if (this.context.right.length > 0 || this.context.question) {
					this.startQuestion(this.context.theme);
				}
				break;

			case Msg.QuestionAnswers: {
				const answers = parseQuestionAnswers(args);
				if (answers) {
					this.context.right = answers.right;
					this.context.wrong = answers.wrong;
					log.info(`Вопрос. Правильные ответы: ${answers.right.join(' | ')}`);
				}
				break;
			}

			case Msg.Content2:
				this.onContent(args);
				break;

			case Msg.Validation2:
				this.onValidation2(args);
				break;

			case Msg.AskValidate:
				this.onAskValidate(args);
				break;

			case Msg.AskSelectPlayer:
				void this.onAskSelectPlayer(args);
				break;

			case Msg.Cancel:
				this.cancelAll('CANCEL от сервера');
				break;

			case Msg.Stop:
			case Msg.RightAnswer:
				this.cancelAll(args[0]);
				this.questionTextLocked = true;
				break;
		}
	}

	private startQuestion(theme: string | null): void {
		this.cancelAll('новый вопрос');
		this.context = { theme, question: null, right: [], wrong: [] };
		this.questionTextLocked = false;
	}

	private onContent(args: string[]): void {
		const content = parseContent2(args);
		if (!content) {
			return;
		}
		for (const item of content.items) {
			if (item.type === 'text' && content.placement === 'screen' && !this.questionTextLocked) {
				this.context.question = this.context.question ? `${this.context.question}\n${item.value}` : item.value;
			}
			if (MEDIA_TYPES.has(item.type)) {
				// Сервер ждёт, пока все люди (включая ведущего) досмотрят медиа. Бот «смотрит» мгновенно.
				void this.transport.send(buildMessage(Msg.Atom, item.type, item.value)).catch(e => log.warn('ATOM:', e));
			}
		}
	}

	private onValidation2(args: string[]): void {
		const validation = parseValidation2(args);
		if (!validation) {
			return;
		}
		this.cancelPending('новая проверка');
		// Ответы из VALIDATION2 точнее: они относятся ровно к этому ответу.
		const context: QuestionContext = { ...this.context, right: validation.right, wrong: validation.wrong };
		const controller = new AbortController();
		this.pending = controller;

		const decide = validation.isOral
			? this.judge.judgeOral({ playerName: validation.playerName, context, signal: controller.signal })
			: this.judge.judgeText({ playerName: validation.playerName, answer: validation.answer, context, signal: controller.signal });

		void decide
			.then(async decision => {
				if (controller.signal.aborted || !decision) {
					return;
				}
				this.pending = null;
				await this.transport.send(buildMessage(Msg.IsRight, decision.isRight ? '+' : '-', 1));
				await this.announce(decision);
			})
			.catch(e => log.error('Ошибка проверки ответа:', e))
			.finally(() => {
				if (this.pending === controller) {
					this.pending = null;
				}
			});
	}

	private onAskValidate(args: string[]): void {
		const request = parseAskValidate(args);
		if (!request) {
			return;
		}
		const controller = new AbortController();
		this.pendingValidations.add(controller);
		const playerName = this.players[request.playerIndex] ?? `Игрок ${request.playerIndex + 1}`;

		void this.judge
			.judgeText({ playerName, answer: request.answer, context: this.context, signal: controller.signal })
			.then(async decision => {
				if (controller.signal.aborted || !decision) {
					return;
				}
				await this.transport.send(buildMessage(Msg.Validate, request.answer, decision.isRight ? '+' : '-', 1));
			})
			.catch(e => log.error('Ошибка досрочной проверки:', e))
			.finally(() => this.pendingValidations.delete(controller));
	}

	private async onAskSelectPlayer(args: string[]): Promise<void> {
		const request = parseAskSelectPlayer(args);
		if (!request || !SHOWMAN_SELECT_REASONS.has(request.reason) || request.indices.length === 0) {
			return;
		}
		const index = request.indices[Math.floor(Math.random() * request.indices.length)];
		log.info(`Выбор игрока (${request.reason}): ${this.players[index] ?? index}`);
		await this.transport.send(buildMessage(Msg.SelectPlayer, index));
	}

	private async announce(decision: Decision): Promise<void> {
		if (this.options.announce && decision.announce) {
			await this.transport.say(decision.announce).catch(e => log.warn('Чат игры:', e));
		}
	}

	private requestInfoSoon(): void {
		if (this.infoRequestTimer) {
			return;
		}
		this.infoRequestTimer = setTimeout(() => {
			this.infoRequestTimer = null;
			void this.transport.send(buildMessage(Msg.Info)).catch(() => undefined);
		}, 500);
	}

	private cancelPending(reason: string): void {
		if (this.pending) {
			log.debug(`Проверка отменена: ${reason}`);
			this.pending.abort(reason);
			this.pending = null;
		}
	}

	cancelAll(reason: string): void {
		this.cancelPending(reason);
		for (const controller of this.pendingValidations) {
			controller.abort(reason);
		}
		this.pendingValidations.clear();
	}

	dispose(): void {
		this.cancelAll('выход из игры');
		if (this.infoRequestTimer) {
			clearTimeout(this.infoRequestTimer);
		}
	}
}
