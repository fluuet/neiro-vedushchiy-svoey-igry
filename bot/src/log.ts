function stamp(): string {
	return new Date().toLocaleTimeString('ru-RU', { hour12: false });
}

export const log = {
	info: (...args: unknown[]) => console.log(stamp(), ...args),
	warn: (...args: unknown[]) => console.warn(stamp(), '⚠', ...args),
	error: (...args: unknown[]) => console.error(stamp(), '✖', ...args),
	debug: (...args: unknown[]) => {
		if (process.env.DEBUG) {
			console.log(stamp(), '·', ...args);
		}
	},
};
