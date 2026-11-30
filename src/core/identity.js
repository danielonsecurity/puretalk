// src/core/identity.js
export async function resolveIdentity(env, input) {
	// 1. If it's already a UUID (v4 format), return it
	if (/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input)) {
		return input;
	}

	// 2. Resolve via identities table
	const row = await env.DB.prepare('SELECT id FROM identities WHERE telegram_id = ? OR web_id = ? OR federated_handle = ?')
		.bind(input, input, input)
		.first();

	return row ? row.id : null;
}
