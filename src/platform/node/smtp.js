// src/platform/node/smtp.js
//
// A small SMTP client (no dependencies) for sending verification mail from a
// self-hosted server: implicit TLS (port 465, SMTP_SECURE=true) or STARTTLS
// when the server offers it, AUTH PLAIN/LOGIN, one message per connection.

import net from 'node:net';
import tls from 'node:tls';
import os from 'node:os';

const TIMEOUT_MS = 20000;

function encodeHeader(value) {
	return /^[\x20-\x7e]*$/.test(value) ? value : `=?UTF-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`;
}

function addressOf(v) {
	const m = /<([^>]+)>/.exec(v);
	return (m ? m[1] : v).trim();
}

function connection(socket) {
	let buffer = '';
	let waiter = null;
	const lines = [];
	const pump = () => {
		// A reply is complete when a line has a space after the code ("250 ok", not "250-...").
		const idx = lines.findIndex((l) => /^\d{3} /.test(l) || /^\d{3}$/.test(l));
		if (idx === -1 || !waiter) return;
		const reply = lines.splice(0, idx + 1);
		const w = waiter;
		waiter = null;
		w.resolve({ code: Number(reply.at(-1).slice(0, 3)), text: reply.join('\n') });
	};
	const onData = (d) => {
		buffer += d.toString('utf8');
		let i;
		while ((i = buffer.indexOf('\r\n')) !== -1) {
			lines.push(buffer.slice(0, i));
			buffer = buffer.slice(i + 2);
		}
		pump();
	};
	const onError = (e) => waiter?.reject(e);
	const attach = (s) => {
		s.on('data', onData);
		s.on('error', onError);
		s.setTimeout(TIMEOUT_MS, () => s.destroy(new Error('SMTP timeout')));
	};
	attach(socket);
	return {
		socket,
		read() {
			return new Promise((resolve, reject) => {
				waiter = { resolve, reject };
				pump();
			});
		},
		async cmd(line, expect) {
			socket.write(`${line}\r\n`);
			const r = await this.read();
			if (expect && !expect.includes(r.code)) throw new Error(`SMTP ${line.split(' ')[0]} failed: ${r.text}`);
			return r;
		},
		upgrade(host) {
			socket.removeListener('data', onData);
			return new Promise((resolve, reject) => {
				const secured = tls.connect({ socket, servername: host }, () => resolve(secured));
				secured.once('error', reject);
				this.socket = socket = secured;
				attach(secured);
			});
		},
	};
}

export async function sendSmtp(env, { from, to, subject, text }) {
	// A line break in an address would become a command of its own.
	if (/[\r\n]/.test(from + to) || /[<>,\s]/.test(to)) throw new Error('not an email address');
	const host = env.SMTP_HOST;
	const secure = String(env.SMTP_SECURE || '').toLowerCase() === 'true' || Number(env.SMTP_PORT) === 465;
	const port = Number(env.SMTP_PORT) || (secure ? 465 : 587);
	const socket = await new Promise((resolve, reject) => {
		const s = secure ? tls.connect({ host, port, servername: host }, () => resolve(s)) : net.connect({ host, port }, () => resolve(s));
		s.once('error', reject);
	});
	const c = connection(socket);
	try {
		const greeting = await c.read();
		if (greeting.code !== 220) throw new Error(`SMTP greeting: ${greeting.text}`);
		const me = env.SMTP_HELO || os.hostname() || 'puretalk';
		let ehlo = await c.cmd(`EHLO ${me}`, [250]);
		if (!secure && /STARTTLS/i.test(ehlo.text) && env.SMTP_STARTTLS !== 'false') {
			await c.cmd('STARTTLS', [220]);
			await c.upgrade(host);
			ehlo = await c.cmd(`EHLO ${me}`, [250]);
		}
		if (env.SMTP_USER) {
			if (/AUTH[ =][^\n]*PLAIN/i.test(ehlo.text)) {
				const plain = Buffer.from(`\0${env.SMTP_USER}\0${env.SMTP_PASS || ''}`).toString('base64');
				await c.cmd(`AUTH PLAIN ${plain}`, [235]);
			} else {
				await c.cmd('AUTH LOGIN', [334]);
				await c.cmd(Buffer.from(env.SMTP_USER).toString('base64'), [334]);
				await c.cmd(Buffer.from(env.SMTP_PASS || '').toString('base64'), [235]);
			}
		}
		await c.cmd(`MAIL FROM:<${addressOf(from)}>`, [250]);
		await c.cmd(`RCPT TO:<${addressOf(to)}>`, [250, 251]);
		await c.cmd('DATA', [354]);
		const domain = addressOf(from).split('@')[1] || 'localhost';
		const body = Buffer.from(text, 'utf8')
			.toString('base64')
			.replace(/.{1,76}/g, '$&\r\n');
		const message = [
			`From: ${from}`,
			`To: ${to}`,
			`Subject: ${encodeHeader(subject)}`,
			`Date: ${new Date().toUTCString()}`,
			`Message-ID: <${crypto.randomUUID()}@${domain}>`,
			'MIME-Version: 1.0',
			'Content-Type: text/plain; charset=utf-8',
			'Content-Transfer-Encoding: base64',
			'',
			body,
		].join('\r\n');
		await c.cmd(`${message}\r\n.`, [250]);
		await c.cmd('QUIT').catch(() => {});
	} finally {
		c.socket.end();
	}
}
