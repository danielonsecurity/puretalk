import fs from 'fs/promises';
import path from 'path';

// --- CONFIGURATION ---
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;

const LOCALES_DIR = './src/config/locales';
const SOURCE_LANG = 'en';

const LANGUAGE_MAP = {
	ar: 'Arabic', bn: 'Bengali', de: 'German', es: 'Spanish', fa: 'Persian',
	fr: 'French', hi: 'Hindi', id: 'Indonesian', it: 'Italian', ja: 'Japanese',
	ko: 'Korean', ms: 'Malay', nl: 'Dutch', pl: 'Polish', pt: 'Portuguese',
	ro: 'Romanian', ru: 'Russian', th: 'Thai', tl: 'Tagalog (Filipino)',
	tr: 'Turkish', uk: 'Ukrainian', ur: 'Urdu', vi: 'Vietnamese', zh: 'Chinese (Simplified)'
};

// 🎯 CLI PARSER: Captures --force/-f key1,key2 arguments from the command line
const FORCE_UPDATE_KEYS = [];
const cliArgs = process.argv.slice(2);

for (let i = 0; i < cliArgs.length; i++) {
	if (cliArgs[i] === '--force' || cliArgs[i] === '-f') {
		if (cliArgs[i + 1]) {
			FORCE_UPDATE_KEYS.push(...cliArgs[i + 1].split(',').map(k => k.trim()));
			i++;
		}
	} else if (cliArgs[i].startsWith('--force=')) {
		FORCE_UPDATE_KEYS.push(...cliArgs[i].split('=')[1].split(',').map(k => k.trim()));
	}
}

if (FORCE_UPDATE_KEYS.length > 0) {
	console.log(`📢 Forced updates enabled for keys: ${FORCE_UPDATE_KEYS.join(', ')}`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function callTranslationAI(targetLangName, keysToTranslate, model) {

	const prompt = `You are a professional software localizer. Translate the following English localization keys into ${targetLangName}.

Rules:
1. Maintain any variables enclosed in brackets (e.g., {name}, {count}, {reward}, {v}) exactly as they are without translating or changing them.
2. Keep all formatting, HTML tags (e.g., <b>, <i>, <tg-spoiler>), and emojis completely intact.
3. Keep the translation natural, matching the tone of a friendly chat application.
4. Respond with a valid JSON object matching the input keys.

Keys to translate:
${JSON.stringify(keysToTranslate, null, 2)}`;

	const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${GEMINI_API_KEY}`;

	const response = await fetch(url, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
		},
		body: JSON.stringify({
			contents: [
				{
					parts: [
						{
							text: prompt,
						},
					],
				},
			],
			generationConfig: {
				responseMimeType: 'application/json',
			},
			safetySettings: [
				{ category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' },
				{ category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_NONE' },
				{ category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_NONE' },
				{ category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_NONE' },
			],
		}),
	});

	if (!response.ok) {
		const errText = await response.text();
		throw new Error(`Gemini API failed: ${response.status} - ${errText}`);
	}

	const data = await response.json();
	const rawText = data.candidates[0].content.parts[0].text.trim();
	return JSON.parse(rawText);
}

// --- RETRY WRAPPER WITH MODEL FALLBACK ---
async function callTranslationAIWithRetry(targetLangName, keysToTranslate) {
	let attempt = 0;
	let delay = 15000;
	let modelIndex = 0;

	// Fallback chain: attempts standard Flash first, then switches to Flash-Lite if congested
	const MODELS = ['gemini-2.5-flash', 'gemini-2.5-flash-lite'];
	const maxRetriesPerModel = 3;

	while (true) {
		const currentModel = MODELS[modelIndex];
		try {
			return await callTranslationAI(targetLangName, keysToTranslate, currentModel);
		} catch (err) {
			attempt++;

			const isTransient =
				err.message.includes('503') ||
				err.message.includes('429') ||
				err.message.includes('500') ||
				err.message.includes('UNAVAILABLE') ||
				err.message.includes('RESOURCE_EXHAUSTED');

			if (isTransient) {
				// If a model is consistently congested, move to the next model in our chain
				if (attempt >= maxRetriesPerModel && modelIndex < MODELS.length - 1) {
					modelIndex++;
					attempt = 0; // Reset attempts for the fallback model
					delay = 15000; // Reset the backoff delay
					console.warn(`   🔀 [Model Fallback] ${currentModel} is busy. Switching to fallback model: ${MODELS[modelIndex]}...`);
					await sleep(5000); // Brief cooling period
					continue;
				}

				if (attempt < maxRetriesPerModel || modelIndex < MODELS.length - 1) {
					console.warn(
						`   ⚠️ [Server Busy - ${currentModel}] Retrying attempt ${attempt}/${maxRetriesPerModel} in ${delay / 1000} seconds...`,
					);
					await sleep(delay);
					delay *= 2; // Exponential backoff (15s -> 30s -> 60s)
				} else {
					throw err; // Out of options on all configured fallback models
				}
			} else {
				throw err; // Stop retrying immediately on non-transient mistakes (like bad API keys)
			}
		}
	}
}

function sortObjectKeys(obj) {
	return Object.keys(obj)
		.sort()
		.reduce((acc, key) => {
			acc[key] = obj[key];
			return acc;
		}, {});
}

async function runTranslationPipeline() {
	if (!GEMINI_API_KEY) {
		console.error('❌ Error: GEMINI_API_KEY environment variable is not set.');
		process.exit(1);
	}

	console.log('🔍 Scanning JSON locale files...');
	const sourceDir = path.join(LOCALES_DIR, SOURCE_LANG);
	const sourceFiles = (await fs.readdir(sourceDir)).filter((f) => f.endsWith('.json'));

	const targetLanguages = (await fs.readdir(LOCALES_DIR)).filter((lang) => lang !== SOURCE_LANG && LANGUAGE_MAP[lang]);

	for (const file of sourceFiles) {
		const sourceFilePath = path.join(sourceDir, file);
		const sourceData = JSON.parse(await fs.readFile(sourceFilePath, 'utf8'));
		const sourceKeys = Object.keys(sourceData);

		for (const targetLang of targetLanguages) {
			const targetLangName = LANGUAGE_MAP[targetLang];
			const targetFilePath = path.join(LOCALES_DIR, targetLang, file);

			let targetData = {};
			try {
				targetData = JSON.parse(await fs.readFile(targetFilePath, 'utf8'));
			} catch (e) {
				console.log(`⚠️ Target file missing, initializing empty: ${targetFilePath}`);
			}

			// Compare English keys against target file keys, overriding if present in the CLI force list
			const missingKeys = sourceKeys.filter(key => {
				const exists = Object.prototype.hasOwnProperty.call(targetData, key);
				const forceUpdate = FORCE_UPDATE_KEYS.includes(key);
				return !exists || forceUpdate;
			});

			if (missingKeys.length === 0) {
				continue;
			}

			console.log(`🌐 [${targetLang.toUpperCase()}] Translating ${missingKeys.length} missing keys in "${file}"...`);

			const packageToTranslate = {};
			missingKeys.forEach((k) => {
				packageToTranslate[k] = sourceData[k];
			});

			try {
				// Throttle initial requests to stay safely under free limits
				console.log(`   ⏳ Throttling: Waiting 13 seconds to respect rate limits...`);
				await sleep(13000);

				// Call the translation function with backup-aware routing
				const translations = await callTranslationAIWithRetry(targetLangName, packageToTranslate);

				Object.assign(targetData, translations);

				sourceKeys.forEach((key) => {
					if (!targetData[key]) targetData[key] = sourceData[key];
				});

				const finalizedData = sortObjectKeys(targetData);
				await fs.writeFile(targetFilePath, JSON.stringify(finalizedData, null, '\t'), 'utf8');
				console.log(`✅ [${targetLang.toUpperCase()}] Updated "${file}" successfully.`);
			} catch (err) {
				console.error(`❌ Failed translating "${file}" for [${targetLang.toUpperCase()}]:`, err.message);
			}
		}
	}
	console.log('🏁 Auto-translation completed.');
}

runTranslationPipeline();
