#!/usr/bin/env node
/**
 * Tiny static file server for trying the examples (no dependencies).
 *
 *   node tools/serve.js [port] [--root dir] [--mount /prefix=dir ...]
 *
 * Pages that load images or SWF files need http://, not file://.
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
let port = 8080;
let root = path.resolve(__dirname, '..');
const mounts = [];
for (let i = 0; i < args.length; ++i) {
	if (args[i] === '--root') root = path.resolve(args[++i]);
	else if (args[i] === '--mount') { const [prefix, dir] = args[++i].split('='); mounts.push([prefix.replace(/\/$/, ''), path.resolve(dir)]); }
	else if (/^\d+$/.test(args[i])) port = +args[i];
}

const TYPES = {
	'.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
	'.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
	'.gif': 'image/gif', '.swf': 'application/x-shockwave-flash', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.txt': 'text/plain; charset=utf-8'
};

function resolve(urlPath) {
	for (const [prefix, dir] of mounts) {
		if (urlPath === prefix || urlPath.startsWith(prefix + '/')) return { base: dir, rel: urlPath.slice(prefix.length) };
	}
	return { base: root, rel: urlPath };
}

http.createServer((req, res) => {
	let urlPath;
	try { urlPath = decodeURIComponent(new URL(req.url, 'http://localhost').pathname); } catch (e) { res.writeHead(400); res.end(); return; }
	const { base, rel } = resolve(urlPath);
	let file = path.join(base, rel);
	if (!file.startsWith(base)) { res.writeHead(403); res.end('Forbidden'); return; }
	fs.stat(file, (err, st) => {
		if (!err && st.isDirectory()) {
			const index = path.join(file, 'index.html');
			if (fs.existsSync(index)) file = index;
			else {
				const items = fs.readdirSync(file).map(n => {
					const isDir = fs.statSync(path.join(file, n)).isDirectory();
					return '<li><a href="' + encodeURI(path.posix.join(urlPath, n)) + (isDir ? '/' : '') + '">' + n + (isDir ? '/' : '') + '</a></li>';
				});
				res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
				res.end('<!DOCTYPE html><meta charset="utf-8"><title>' + urlPath + '</title><ul>' + items.join('') + '</ul>');
				return;
			}
		} else if (err) { res.writeHead(404); res.end('Not found'); return; }
		res.writeHead(200, { 'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
		fs.createReadStream(file).pipe(res);
	});
}).listen(port, '127.0.0.1', () => console.log('Flanvas dev server on http://localhost:' + port + '/'));
