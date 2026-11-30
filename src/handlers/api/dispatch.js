// src/handlers/api/dispatch.js
//
// Lets REST endpoints trigger exactly what the equivalent Telegram button or
// command does, so the web and Telegram never run different logic.

/** @param opts.transport 'web' (default) or 'internal' (the system acting for the user; keeps their delivery app) */
export async function dispatchCallback(env, userId, data, outerCtx = null, { transport = 'web' } = {}) {
	const { handleCallback } = await import('../callback.js');
	const pending = [];
	const ctx = outerCtx || { waitUntil: (p) => pending.push(Promise.resolve(p).catch(() => {})) };
	await handleCallback(
		{
			id: `web:${userId}:api`,
			from: { id: String(userId) },
			data,
			message: { message_id: 0, chat: { id: String(userId), type: 'private' } },
			_transport: transport,
		},
		env,
		ctx,
	);
	while (pending.length) await Promise.allSettled(pending.splice(0));
}

export async function dispatchCommand(env, userId, text) {
	const { handleMessage } = await import('../message.js');
	const pending = [];
	const ctx = { waitUntil: (p) => pending.push(Promise.resolve(p).catch(() => {})) };
	await handleMessage(
		{
			message_id: 0,
			date: Math.floor(Date.now() / 1000),
			chat: { id: String(userId), type: 'private' },
			from: { id: String(userId) },
			text,
			_transport: 'web',
		},
		env,
		ctx,
	);
	while (pending.length) await Promise.allSettled(pending.splice(0));
}
