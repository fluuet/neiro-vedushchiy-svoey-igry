import { EventEmitter } from 'node:events';
import * as signalR from '@microsoft/signalr';
import { MessagePackHubProtocol } from '@microsoft/signalr-protocol-msgpack';
import { log } from '../log.js';
import type { GameAddress } from './invite.js';
import { JOIN_ERRORS } from './protocol.js';

/** Сообщение хаба SIGame (контракт Message из SIOnline). */
export interface HubMessage {
	IsSystem: boolean;
	Sender: string;
	Text: string;
}

export interface JoinOptions {
	userName: string;
	password?: string | null;
}

interface SIGameClientEvents {
	system: [text: string, sender: string];
	chat: [text: string, sender: string];
	closed: [reason: string];
	reconnected: [];
}

/**
 * Подключение к игре на сервере SIGame как ведущий — так же, как это делает веб-клиент
 * SIOnline (SIHostClient.ts): SignalR-хаб `<hostUri>/sihost`, протокол MessagePack, метод JoinGame2.
 */
export class SIGameClient extends EventEmitter<SIGameClientEvents> {
	private connection: signalR.HubConnection | null = null;
	private joinRequest: Record<string, unknown> | null = null;
	private stopping = false;

	constructor(private readonly address: GameAddress) {
		super();
	}

	get userName(): string {
		return (this.joinRequest?.UserName as string) ?? '';
	}

	async connectAndJoin(options: JoinOptions): Promise<void> {
		const hubUrl = this.address.hostUri.replace(/\/?$/, '/') + 'sihost';
		const connection = new signalR.HubConnectionBuilder()
			.withUrl(hubUrl)
			.withHubProtocol(new MessagePackHubProtocol())
			.withAutomaticReconnect({ nextRetryDelayInMilliseconds: ctx => (this.stopping ? null : Math.min(1000 * (ctx.previousRetryCount + 1), 5000)) })
			.configureLogging(signalR.LogLevel.Warning)
			.build();

		connection.on('Receive', (message: HubMessage) => {
			if (message.IsSystem) {
				this.emit('system', message.Text, message.Sender);
			} else {
				this.emit('chat', message.Text, message.Sender);
			}
		});
		connection.on('Disconnect', () => {
			if (!this.stopping) {
				this.emit('closed', 'сервер отключил бота от игры');
			}
		});
		// Сервер сообщает о смене участников; нам достаточно INFO2, но обработчик нужен, чтобы не было предупреждений.
		connection.on('GamePersonsChanged', () => undefined);

		connection.onreconnected(async () => {
			try {
				await this.join();
				log.info('SIGame: переподключились к игре');
				this.emit('reconnected');
			} catch (e) {
				this.emit('closed', `не удалось вернуться в игру: ${errorText(e)}`);
			}
		});
		connection.onclose(error => {
			if (!this.stopping) {
				this.emit('closed', `соединение потеряно${error ? `: ${error.message}` : ''}`);
			}
		});

		this.connection = connection;
		await connection.start();

		this.joinRequest = {
			GameId: this.address.gameId,
			UserName: options.userName,
			Role: 'Showman',
			Sex: 'Male',
			AuthorizationMode: 'None',
			AuthTicket: null,
			Password: options.password ?? null,
			Pin: null,
		};
		await this.join();
	}

	private async join(): Promise<void> {
		if (!this.connection || !this.joinRequest) {
			throw new Error('Нет подключения к серверу');
		}
		const result = await this.connection.invoke<string>('JoinGame2', this.joinRequest);
		if (result !== 'Success') {
			throw new Error(JOIN_ERRORS[result] ?? `сервер ответил ${result}`);
		}
	}

	/** Системное сообщение игре (команда ведущего). */
	async send(text: string): Promise<void> {
		await this.connection?.invoke('SendMessage', { Text: text, IsSystem: true, Sender: this.userName, Receiver: '@' });
	}

	/** Реплика в общий чат игры. */
	async say(text: string): Promise<void> {
		await this.connection?.invoke('SendMessage', { Text: text, IsSystem: false, Sender: this.userName, Receiver: '*' });
	}

	async disconnect(): Promise<void> {
		this.stopping = true;
		const connection = this.connection;
		this.connection = null;
		await connection?.stop();
	}
}

export function errorText(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}
