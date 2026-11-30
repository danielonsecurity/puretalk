// Account verification by email: SMTP, Resend, or switched off.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import net from 'node:net';
import { createHarness } from './harness.js';

let h;
afterEach(async () => {
	await h?.close();
});

/** A tiny SMTP server that records what it receives. */
function fakeSmtp({ requireAuth = true } = {}) {
	const mails = [];
	const server = net.createServer((sock) => {
		let data = null;
		let authed = !requireAuth;
		let mail = {};
		sock.write('220 fake ESMTP\r\n');
		let buf = '';
		sock.on('data', (chunk) => {
			buf += chunk.toString();
			let i;
			while ((i = buf.indexOf('\r\n')) !== -1) {
				const line = buf.slice(0, i);
				buf = buf.slice(i + 2);
				if (data !== null) {
					if (line === '.') {
						mails.push({ ...mail, data: data.join('\n') });
						data = null;
						sock.write('250 queued\r\n');
					} else data.push(line);
					continue;
				}
				if (/^EHLO/.test(line)) sock.write('250-fake\r\n250 AUTH PLAIN LOGIN\r\n');
				else if (/^AUTH PLAIN /.test(line)) {
					const [, user, pass] = Buffer.from(line.slice(11), 'base64').toString().split('\0');
					authed = user === 'mailer' && pass === 'secret';
					sock.write(authed ? '235 ok\r\n' : '535 no\r\n');
				} else if (/^MAIL FROM/.test(line)) {
					if (!authed) sock.write('530 auth first\r\n');
					else {
						mail.from = line;
						sock.write('250 ok\r\n');
					}
				} else if (/^RCPT TO/.test(line)) {
					mail.to = line;
					sock.write('250 ok\r\n');
				} else if (line === 'DATA') {
					data = [];
					sock.write('354 go\r\n');
				} else if (line === 'QUIT') {
					sock.write('221 bye\r\n');
					sock.end();
				} else sock.write('500 ?\r\n');
			}
		});
	});
	return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, mails, port: server.address().port })));
}

async function register(email = 'new@example.com') {
	const { handleApiRequest } = await import('../src/handlers/api/auth.js');
	const res = await handleApiRequest(
		new Request('https://puretalk.test/api/auth/register', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ email, password: 'correct horse battery', username: 'Newbie', age: 25 }),
		}),
		h.env,
		h.ctx,
	);
	return { status: res.status, body: await res.json() };
}

describe('email verification', () => {
	it('sends the link over SMTP and verifies the account with it', async () => {
		const smtp = await fakeSmtp();
		h = await createHarness({
			EMAIL_PROVIDER: 'smtp',
			SMTP_HOST: '127.0.0.1',
			SMTP_PORT: String(smtp.port),
			SMTP_USER: 'mailer',
			SMTP_PASS: 'secret',
			EMAIL_FROM: 'PureTalk <noreply@example.com>',
			PUBLIC_BASE_URL: 'https://chat.example.com',
		});
		const { setSmtpDriver } = await import('../src/platform/email.js');
		const { sendSmtp } = await import('../src/platform/node/smtp.js');
		setSmtpDriver(sendSmtp);
		try {
			const r = await register();
			expect(r.status).toBe(201);
			expect(r.body).toMatchObject({ account_status: 'unverified', verification_mail_sent: true });
			expect(smtp.mails).toHaveLength(1);
			expect(smtp.mails[0].to).toContain('new@example.com');
			const body = Buffer.from(smtp.mails[0].data.split('\n\n').slice(1).join('').replace(/\s/g, ''), 'base64').toString();
			const link = body.match(/https:\/\/chat\.example\.com\/api\/auth\/verify\?token=[0-9a-f-]+/)[0];

			const { handleApiRequest } = await import('../src/handlers/api/auth.js');
			await handleApiRequest(new Request(link.replace('https://chat.example.com', 'https://puretalk.test')), h.env, h.ctx);
			const row = await h.db.prepare('SELECT account_status FROM users WHERE id = ?').bind(r.body.user_id).first();
			expect(row.account_status).toBe('registered');
		} finally {
			setSmtpDriver(null);
			smtp.server.close();
		}
	});

	it('reports a failed send instead of pretending, and lets the user ask again later', async () => {
		h = await createHarness({ EMAIL_PROVIDER: 'smtp', SMTP_HOST: '127.0.0.1', SMTP_PORT: '1' });
		const { setSmtpDriver } = await import('../src/platform/email.js');
		const { sendSmtp } = await import('../src/platform/node/smtp.js');
		setSmtpDriver(sendSmtp);
		try {
			const r = await register('fail@example.com');
			expect(r.body).toMatchObject({ account_status: 'unverified', verification_mail_sent: false });
			expect(r.body.message).toMatch(/could not be sent/);

			const { handleApiRequest } = await import('../src/handlers/api/auth.js');
			const again = await handleApiRequest(
				new Request('https://puretalk.test/api/auth/resend-verification', { method: 'POST', headers: { Authorization: `Bearer ${r.body.session_id}` } }),
				h.env,
				h.ctx,
			);
			expect(again.status).toBe(502);
		} finally {
			setSmtpDriver(null);
		}
	});

	it('verifies at once when the instance turned verification off', async () => {
		h = await createHarness({ EMAIL_VERIFICATION: 'off' });
		const r = await register('free@example.com');
		expect(r.body.account_status).toBe('registered');
		const row = await h.db.prepare('SELECT account_status FROM users WHERE id = ?').bind(r.body.user_id).first();
		expect(row.account_status).toBe('registered');
	});

	it('uses Resend when configured', async () => {
		h = await createHarness({ RESEND_API_KEY: 're_test', EMAIL_FROM: 'PureTalk <hi@example.com>' });
		const sent = [];
		const before = globalThis.fetch;
		globalThis.fetch = async (input, init) => {
			const url = typeof input === 'string' ? input : input.url;
			if (url === 'https://api.resend.com/emails') {
				sent.push({ auth: init.headers.Authorization, body: JSON.parse(init.body) });
				return Response.json({ id: 'x' });
			}
			return before(input, init);
		};
		try {
			const r = await register('resend@example.com');
			expect(r.body.verification_mail_sent).toBe(true);
			expect(sent[0]).toMatchObject({ auth: 'Bearer re_test', body: { to: ['resend@example.com'], from: 'PureTalk <hi@example.com>' } });
		} finally {
			globalThis.fetch = before;
		}
	});
});
