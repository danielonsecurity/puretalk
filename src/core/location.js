// src/core/location.js

/**
 * Resilient JSON parser that safely handles both pre-parsed objects
 * and Markdown-wrapped strings (e.g., ```json ... ```) returned by LLMs.
 */
function parseSafeJson(input) {
	if (!input) return null;

	// Quirk B: If Cloudflare already pre-parsed it, bypass JSON.parse entirely
	if (typeof input === 'object') {
		return input;
	}

	if (typeof input === 'string') {
		let cleaned = input.trim();
		// Quirk A: Clean markdown blocks (```json ... ``` or ``` ... ```)
		if (cleaned.startsWith('```')) {
			cleaned = cleaned
				.replace(/^```(?:json)?\n?/i, '')
				.replace(/\n?```$/i, '')
				.trim();
		}
		try {
			return JSON.parse(cleaned);
		} catch (e) {
			console.error('[SAFE-JSON-PARSE-FAIL]', e.message, 'Raw input:', input);
			return null;
		}
	}

	return null;
}

/**
 * Uses Cloudflare Workers AI with json_schema validation to parse
 * unstructured user input into standard geographical coordinates.
 */
// src/core/location.js

/**
 * Uses Cloudflare Workers AI with json_schema validation to parse
 * unstructured user input into standard geographical coordinates.
 */
export async function parseLocationWithAI(env, rawText) {
	if (!env.AI) return null; // no Workers AI binding (e.g. self-hosted): caller falls back to manual entry
	// 🎯 FIXED: Changed to the active fast-precision model that natively supports JSON Schema
	const model = '@cf/meta/llama-3.1-8b-instruct-fast';

	const systemPrompt =
		`You are a highly precise geopolitical geocoding engine.\n` +
		`Analyze the user's location input and extract structured location data.\n\n` +
		`Supported Continents: 'Europe', 'North America', 'South America', 'Asia', 'Africa', 'Oceania', 'Antarctica'.\n\n` +
		`Rules:\n` +
		`- If they paste a flag emoji (e.g., 🇧🇷), resolve it to 'Brazil' and 'BR'.\n` +
		`- If they type in their native language (e.g., 'Deutschland'), translate and standardize it to English ('Germany', 'DE').\n` +
		`- If they specify a city/state (e.g., 'Tokyo' or 'Texas'), resolve the correct country and continent.\n` +
		`- If the input is nonsense or cannot be verified, set all fields to null.`;

	const schema = {
		type: 'object',
		properties: {
			country: { type: 'string' },
			countryCode: { type: 'string' },
			continent: { type: 'string' },
			region: { type: 'string' },
		},
	};

	try {
		const response = await env.AI.run(model, {
			messages: [
				{ role: 'system', content: systemPrompt },
				{ role: 'user', content: `Input: "${rawText}"` },
			],
			response_format: {
				type: 'json_schema',
				json_schema: schema,
			},
		});

		if (!response?.response) return null;

		const parsed = parseSafeJson(response.response);
		if (!parsed) return null;

		if (parsed.country && parsed.countryCode) {
			return {
				country: parsed.country,
				countryCode: parsed.countryCode.toUpperCase(),
				continent: parsed.continent || 'Unknown',
				region: parsed.region || null,
				rawInput: rawText,
			};
		}
		return null;
	} catch (e) {
		console.error('[AI-LOCATION-CRASH]', e);
		return null;
	}
}
