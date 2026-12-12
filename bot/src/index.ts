import { resolve } from 'node:path';
import {
	ChatInputCommandInteraction,
	Client,
	Events,
	GatewayIntentBits,
	MessageFlags,
	PermissionFlagsBits,
	SlashCommandBuilder,
	type AutocompleteInteraction,
	type Guild,
} from 'discord.js';
import { generateDependencyReport } from '@discordjs/voice';
import { config } from './config.js';
import { log } from './log.js';
import { MlClient } from './ml/MlClient.js';
import { ModelHost } from './ml/ModelHost.js';
import { GameSession } from './session/GameSession.js';
import { PlayerLinks } from './session/PlayerLinks.js';
import { resolveInviteLink, resolvePin, type GameAddress } from './sigame/invite.js';
import { errorText } from './sigame/SIGameClient.js';

type Command = ChatInputCommandInteraction<'cached'>;

const commands = [
	new SlashCommandBuilder()
		.setName('host')
		.setDescription('Стать ведущим игры SIGame и слушать ответы в вашем голосовом канале')
		.addStringOption(o => o.setName('link').setDescription('Ссылка-приглашение в игру (https://sigame.vladimirkhil.com/?_…)'))
		.addIntegerOption(o => o.setName('pin').setDescription('PIN игры (вместо ссылки)'))
		.addStringOption(o => o.setName('password').setDescription('Пароль игры, если есть')),
	new SlashCommandBuilder()
		.setName('link')
		.setDescription('Привязать игрока SIGame к участнику Discord')
		.addStringOption(o => o.setName('player').setDescription('Имя в SIGame').setRequired(true).setAutocomplete(true))
		.addUserOption(o => o.setName('user').setDescription('Участник Discord (по умолчанию — вы)')),
	new SlashCommandBuilder()
		.setName('unlink')
		.setDescription('Убрать привязку игрока SIGame')
		.addStringOption(o => o.setName('player').setDescription('Имя в SIGame').setRequired(true).setAutocomplete(true)),
	new SlashCommandBuilder().setName('status').setDescription('Кого слушает ведущий и к какой игре подключён'),
	new SlashCommandBuilder().setName('stop').setDescription('Ведущему выйти из игры и голосового канала'),
].map(c => c.toJSON());

const ml = new MlClient(config.mlUrl);
const models = new ModelHost(ml);
const links = new PlayerLinks(resolve(config.dataDir, 'links.json'));
/** Одна игра на сервер Discord. */
const sessions = new Map<string, GameSession>();

const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates] });

async function registerCommands(guild: Guild): Promise<void> {
	try {
		await guild.commands.set(commands);
	} catch (e) {
		log.warn(`Не удалось зарегистрировать команды на сервере «${guild.name}»: ${errorText(e)}`);
	}
}

client.once(Events.ClientReady, async ready => {
	log.info(`Discord: вошёл как ${ready.user.tag}`);
	const permissions = PermissionFlagsBits.ViewChannel | PermissionFlagsBits.Connect | PermissionFlagsBits.SendMessages;
	log.info(
		`Ссылка для добавления бота на сервер: https://discord.com/oauth2/authorize?client_id=${ready.user.id}&scope=bot%20applications.commands&permissions=${permissions}`,
	);
	const guilds = config.discordGuildId
		? [await ready.guilds.fetch(config.discordGuildId)]
		: [...ready.guilds.cache.values()];
	await Promise.all(guilds.map(registerCommands));
	log.info(`Команды зарегистрированы на серверах: ${guilds.map(g => g.name).join(', ') || '— (бот ещё не добавлен ни на один сервер)'}`);

	if (process.env.BOT_ML_PYTHON) {
		log.info('Модели загружаются по /host.');
		return;
	}
	try {
		const health = await ml.health();
		log.info(`ML-сервис: Whisper ${health.whisper_model} на ${health.device}, судья ${health.judge_backend} (${health.judge_model})`);
	} catch (e) {
		log.warn(`ML-сервис недоступен (${config.mlUrl}): ${errorText(e)}. Запустите ml/server.py`);
	}
});

client.on(Events.GuildCreate, guild => void registerCommands(guild));

client.on(Events.InteractionCreate, async interaction => {
	if (interaction.isAutocomplete()) {
		await onAutocomplete(interaction).catch(() => undefined);
		return;
	}
	if (!interaction.isChatInputCommand() || !interaction.inCachedGuild()) {
		return;
	}
	try {
		switch (interaction.commandName) {
			case 'host':
				await onHost(interaction);
				break;
			case 'link':
				await onLink(interaction);
				break;
			case 'unlink':
				await onUnlink(interaction);
				break;
			case 'status':
				await onStatus(interaction);
				break;
			case 'stop':
				await onStop(interaction);
				break;
		}
	} catch (e) {
		log.error(`Команда /${interaction.commandName}:`, e);
		const content = `Ошибка: ${errorText(e)}`;
		if (interaction.deferred || interaction.replied) {
			await interaction.editReply(content).catch(() => undefined);
		} else {
			await interaction.reply({ content, flags: MessageFlags.Ephemeral }).catch(() => undefined);
		}
	}
});

async function onHost(interaction: Command): Promise<void> {
	const voiceChannel = interaction.member.voice.channel;
	if (!voiceChannel) {
		await interaction.reply({ content: 'Сначала зайдите в голосовой канал, где сидят игроки.', flags: MessageFlags.Ephemeral });
		return;
	}
	const link = interaction.options.getString('link');
	const pin = interaction.options.getInteger('pin');
	if (!link && pin === null) {
		await interaction.reply({ content: 'Укажите ссылку-приглашение (`link`) или PIN игры (`pin`).', flags: MessageFlags.Ephemeral });
		return;
	}

	await interaction.deferReply();
	const address: GameAddress = link ? await resolveInviteLink(link) : await resolvePin(pin!);
	const guildId = interaction.guildId;
	await sessions.get(guildId)?.stop('запущена новая игра');

	const channel = interaction.channel;
	const session = new GameSession(address, voiceChannel, ml, links, {
		notify: text => {
			if (channel?.isSendable()) {
				void channel.send(text).catch(() => undefined);
			}
		},
		onEnded: async () => {
			if (sessions.get(guildId) === session) {
				sessions.delete(guildId);
			}
			await models.release(session);
		},
	});
	sessions.set(guildId, session);

	try {
		await interaction.editReply('Подготавливаю распознавание и судью…');
		if (sessions.get(guildId) !== session) return;
		await models.acquire(session);
		if (sessions.get(guildId) !== session) {
			await interaction.editReply('Запуск отменён.');
			return;
		}
		await session.start(interaction.options.getString('password'));
		if (sessions.get(guildId) !== session) return;
	} catch (e) {
		await session.stop(`не удалось подключиться: ${errorText(e)}`);
		throw e;
	}

	await interaction.editReply(
		[
			`🎙 Веду игру ${address.gameId} и слушаю канал «${voiceChannel.name}».`,
			'Игроки сопоставляются с Discord по имени. Если имя в SIGame другое — `/link`.',
			'Проверить привязки: `/status`.',
		].join('\n'),
	);
}

async function onLink(interaction: Command): Promise<void> {
	const player = interaction.options.getString('player', true);
	const user = interaction.options.getUser('user') ?? interaction.user;
	links.link(player, user.id);
	await interaction.reply({ content: `Игрок SIGame «${player}» = <@${user.id}>.`, allowedMentions: { parse: [] } });
}

async function onUnlink(interaction: Command): Promise<void> {
	const player = interaction.options.getString('player', true);
	const removed = links.unlink(player);
	await interaction.reply({ content: removed ? `Привязка «${player}» удалена.` : `Для «${player}» привязки не было.`, flags: MessageFlags.Ephemeral });
}

async function onStatus(interaction: Command): Promise<void> {
	const session = sessions.get(interaction.guildId);
	await interaction.reply({
		content: session ? session.describe() : 'Сейчас не веду ни одной игры. Запустите `/host`.',
		flags: MessageFlags.Ephemeral,
	});
}

async function onStop(interaction: Command): Promise<void> {
	const session = sessions.get(interaction.guildId);
	if (!session) {
		await interaction.reply({ content: 'Я и так не веду игру.', flags: MessageFlags.Ephemeral });
		return;
	}
	await interaction.reply('Выхожу из игры.');
	await session.stop(`остановлено командой /stop (${interaction.user.displayName})`);
}

async function onAutocomplete(interaction: AutocompleteInteraction): Promise<void> {
	const focused = interaction.options.getFocused().toLowerCase();
	const players = interaction.guildId ? (sessions.get(interaction.guildId)?.controller.players ?? []) : [];
	await interaction.respond(
		players
			.filter(p => p.toLowerCase().includes(focused))
			.slice(0, 25)
			.map(p => ({ name: p, value: p })),
	);
}

async function shutdown(): Promise<void> {
	log.info('Завершение работы…');
	await Promise.all([...sessions.values()].map(s => s.stop('бот выключен')));
	await client.destroy();
	process.exit(0);
}

process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());

if (!config.discordToken) {
	log.error('Не задан DISCORD_TOKEN в файле .env (см. README.md)');
	process.exit(1);
}
log.debug(generateDependencyReport());
try {
	await client.login(config.discordToken);
} catch (e) {
	log.error(`Discord не принял DISCORD_TOKEN: ${errorText(e)}`);
	process.exit(1);
}
