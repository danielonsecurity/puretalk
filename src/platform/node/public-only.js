// src/platform/node/public-only.js
//
// OUTGOING_PUBLIC_ONLY=1: this server never connects to private addresses (its own
// machine, the Docker networks, a VPN). For servers hosted for someone else: their
// admin types in addresses the server then contacts (federation, visits), and must
// not reach the host's network that way. Checked on the address that is connected
// to, after DNS, so a name that points inside doesn't get through either.

import dns from 'node:dns';
import net from 'node:net';

const inside = new net.BlockList();
for (const [a, n] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]]) inside.addSubnet(a, n, 'ipv4');
// 64:ff9b::/96 and 2002::/16 carry IPv4 addresses.
for (const [a, n] of [['::', 127], ['64:ff9b::', 96], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]) inside.addSubnet(a, n, 'ipv6');

export function isPrivateAddress(ip) {
	const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1];
	if (v4) return inside.check(v4, 'ipv4');
	const family = net.isIP(ip);
	return !family || inside.check(ip, family === 6 ? 'ipv6' : 'ipv4');
}

const refused = (host) => Object.assign(new Error(`${host} is a private address`), { code: 'EPRIVATE' });

/** Guards every outgoing connection of this process (fetch and WebSockets use net.Socket). */
export function onlyPublicConnections() {
	const connect = net.Socket.prototype.connect;
	net.Socket.prototype.connect = function (...args) {
		// net.connect() passes its arguments already normalised, as one array.
		const o = Array.isArray(args[0]) ? args[0][0] : args[0];
		if (o && typeof o === 'object') {
			const host = String(o.host || 'localhost').replace(/^\[|\]$/g, '');
			if (o.path || (net.isIP(host) && isPrivateAddress(host))) {
				process.nextTick(() => this.destroy(refused(host)));
				return this;
			}
			const lookup = o.lookup || dns.lookup;
			o.lookup = (name, opts, cb) =>
				lookup(name, opts, (err, address, family) => {
					if (err) return cb(err);
					const all = Array.isArray(address) ? address : [{ address, family }];
					const ok = all.filter((x) => !isPrivateAddress(x.address));
					if (!ok.length) return cb(refused(name));
					return Array.isArray(address) ? cb(null, ok) : cb(null, ok[0].address, ok[0].family);
				});
		}
		return connect.apply(this, args);
	};
	return () => (net.Socket.prototype.connect = connect);
}
