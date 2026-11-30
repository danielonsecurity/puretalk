// src/ui/polls.js
import { esc } from '../lib/utils.js';
import { t } from '../config/locales.js';

export function renderPollUI(question, options, votes = {}, lang = 'en') {
	const totalVotes = Object.keys(votes).length;
	let txt = t(lang, 'poll_community_header') + '\n\n';
	txt += `<b>${esc(question)}</b>\n\n`;

	options.forEach((opt, idx) => {
		const count = Object.values(votes).filter((v) => v === idx).length;
		const percent = totalVotes > 0 ? Math.round((count / totalVotes) * 100) : 0;

		const barLength = 10;
		const filled = Math.round((percent / 100) * barLength);
		const bar = '▓'.repeat(filled) + '░'.repeat(barLength - filled);

		txt += `${esc(opt)}\n<code>${bar}</code> ${percent}% (${count})\n\n`;
	});

	txt += t(lang, 'poll_total_voters', { totalVotes });
	return txt;
}
