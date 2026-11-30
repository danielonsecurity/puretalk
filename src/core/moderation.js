// src/core/moderation.js

/**
 * Universal anti-flood check for gender/demographic noise [1]
 */
export function isGenderNoise(text) {
	if (!text) return false;

	// 1. Normalize spacing by stripping any whitespace before trailing question marks or periods (e.g., "f ?" -> "f?")
	const clean = text
		.trim()
		.toLowerCase()
		.replace(/\s+([?.]+)$/, '$1');
	if (!clean) return false;

	// 2. Match standalone "<gender> <presence>" queries (e.g., "girl here?", "cewek disini?", "парень тут?")
	const genders = 'f|m|girl|boy|girls|boys|female|male|co|ce|cowo|cewe|cowok|cewek|парень|девушка|парни|девушки|девочки|мальчики';
	const presence = 'here|disini|тут|здесь';
	// The gender word must stand alone: "I'm here" is not "m here".
	if (new RegExp(`(?:^|[^\\p{L}\\p{N}'’])(${genders})s?\\s+(${presence})(?![\\p{L}\\p{N}])`, 'u').test(clean)) return true;

	// --- Original Regex Rules ---
	if (/^[mfwмждп][?.]*$/.test(clean)) return true;
	if (/^(mf|fm|mw|wm|мж|жм|دپ|پد|asl)[?.]*$/.test(clean)) return true;
	if (/^(co|ce|cece|ceco|coce|lka|lki)[?.]*$/.test(clean)) return true;

	if (/^i['m]*\s*(am)?\s*[mf][?.]*$/.test(clean)) return true;
	if (/^(gw|gwa|gua|i['m]*)\s*(am)?\s*(co|ce|cece|ceco|coce)[?.]*$/.test(clean)) return true;
	if (/^(gw|gwa|gua|i['m]*)\s*(am)?\s*(cowo|cewe|cowok|cewek)[?.]*$/.test(clean)) return true;
	if (/^(im|i['m]*\s*am)\s*(boy|girl|male|female)[?.]*$/.test(clean)) return true;
	if (/^(я|im|i['m]*\s*am)\s*(м|ж|парень|девушка)[?.]*$/.test(clean)) return true;
	if (/^(man|من)\s*(pesar|dokhtar|پسر|دختر|پسرما|دخترم)[?.]*$/.test(clean)) return true;
	if (/^(ich\s+)?bin\s+(ein\s+)?(junge|mädchen|mädel|frau|mann|[mw])[?.]*$/.test(clean)) return true;

	const standaloneNouns =
		'cowo|cewe|cowok|cewek|ladka|ladki|boy|girl|guy|female|male|парень|девушка|девочка|мальчик|دختر|پسر|دختri|pesari|اصل|dokhtar|pesar|dokhtari|pesari|junge|mädchen|mädel|frau|mann';
	if (new RegExp(`^(${standaloneNouns})(\\s+kah)?[?.]*$`).test(clean)) return true;

	if (/\b(m\s*(?:\/|or)\s*f|f\s*(?:\/|or)\s*m)\b/.test(clean)) return true;
	if (/\b(m\s*(?:\/|oder)\s*w|w\s*(?:\/|oder)\s*m)\b/.test(clean)) return true;
	if (/\b(boy\s*(?:\/|or)\s*girl|girl\s*(?:\/|or)\s*boy)\b/.test(clean)) return true;
	if (/\b(junge\s*(?:\/|oder)\s*mädchen|mädchen\s*(?:\/|oder)\s*junge)\b/.test(clean)) return true;
	if (/\b(co\s*(?:\/|or|dan|ato|atau)\s*ce|ce\s*(?:\/|or|dan|atau)\s*co)\b/.test(clean)) return true;
	if (/\b(cowo\s*(?:\/|or|dan|ato|atau)\s*cewe|cewe\s*(?:\/|or|dan|atau)\s*cowo)\b/.test(clean)) return true;
	if (/\b(cowok\s*(?:\/|or|dan|ato|atau)\s*cewek|cewek\s*(?:\/|or|dan|atau)\s*cowok)\b/.test(clean)) return true;
	if (/\b(ladka\s*(?:\/|or|ya)\s*ladki|ladki\s*(?:\/|or|ya)\s*ladka)\b/.test(clean)) return true;
	if (/\b(lka\s*(?:\/|or|ya)\s*lki|lki\s*(?:\/|or|ya)\s*lka)\b/.test(clean)) return true;
	if (/\b(м\s*(?:\/|или)\s*ж|ж\s*(?:\/|или)\s*м)\b/.test(clean)) return true;
	if (/\b(парень\s*(?:\/|или)\s*девушка|девушка\s*(?:\/|или)\s*парень)\b/.test(clean)) return true;
	if (/\b(to|تو)\s+(dokhtar|pesar|dokhtari|pesari|دختر|پسر|دختری|پسری)\b/.test(clean)) return true;
	if (/\bbist\s+(du|u)\s+(m|f|junge|mädchen|frau|mann)\b/.test(clean)) return true;
	if (/\b(bist|bist\s+du)\s+(m|f|cowo|cewe)\b/.test(clean)) return true;

	if (/\bany\s+(f|m|girl|boy|girls|boys|female|male)s?(\s+here)?\b/.test(clean)) return true;
	if (/\b(ada|sp)\s+(co|ce|cece|ceco|coce|cowo|cewe|cowok|cewek)s?(\s+disini|here)?\b/.test(clean)) return true;
	if (/\b(есть|кто)\s+(м|ж|парень|девушка|парни|девушки|девочки|мальчики)s?(\s+тут|здесь)?\b/.test(clean)) return true;
	if (/\b(jemand|wer)\s+(m|f|j|w|boy|girl|cowo|cewe|cowok|cewek|mäдchen|jungs|junge|frauen|männer)\b/.test(clean)) return true;
	if (/\b(ist\s+here\s+ein)\s+(boy|girl|mädchen|junge)\b/.test(clean)) return true;
	if (/\b(dokhtar|pesar)\s+(hast|hasti)\b/.test(clean)) return true;
	if (/\b(دختر|پسر)\s+(هست|هستی)\b/.test(clean)) return true;
	if (/\b(اصل|asl)\s*(بده|بدی|bedeh|bedi)\b/.test(clean)) return true;

	if (/\bare\s+(you|u)\s+[mf]\b/.test(clean)) return true;
	if (/\bare\s+(you|u)\s+(co|ce|cece|ceco|cowo|cewe|cowok|cewek|boy|girl)\b/.test(clean)) return true;
	if (/\b(kamu|lu|u)\s+(co|ce|cece|ceco|cowo|cewe|cowok|cewek)\b/.test(clean)) return true;
	if (/\b(ты|вы)\s+(м|ж|парень|девушка)\b/.test(clean)) return true;
	if (/\b(to|تو)\s+(dokhtar|pesar|dokhtari|pesari|دختر|پسر|دختری|پسری)\b/.test(clean)) return true;
	if (/\bbist\s+(du|u)\s+(m|f|junge|mädchen|frau|mann)\b/.test(clean)) return true;
	if (/\b(bist|bist\s+du)\s+(m|f|cowo|cewe)\b/.test(clean)) return true;

	return false;
}
