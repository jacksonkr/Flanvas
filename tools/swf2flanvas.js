#!/usr/bin/env node
/**
 * swf2flanvas - converts a .swf file into a Flanvas page.
 *
 *   node tools/swf2flanvas.js movie.swf [-o outdir] [--name name] [--info] [--json]
 *
 * Writes to outdir (default ./<name>-flanvas):
 *   <name>.html          a page that plays the movie (works from file://)
 *   <name>.flanvas.js    the converted movie data
 *   flanvas/             the runtime (flanvas.js, swf/parser.js, swf/avm1.js, swf/player.js)
 * With --json it writes <name>.flanvas.json instead of the .js/.html pair.
 * With --info it only prints what is in the file.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const SWF = require('../src/swf/parser.js');

/* --- minimal PNG encoder (RGBA, 8 bit) --- */

const CRC_TABLE = (() => {
	const t = new Int32Array(256);
	for (let n = 0; n < 256; ++n) { let c = n; for (let k = 0; k < 8; ++k) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; }
	return t;
})();
function crc32(buf) { let c = -1; for (let i = 0; i < buf.length; ++i) c = CRC_TABLE[(c ^ buf[i]) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0; }
function chunk(type, data) {
	const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
	const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
	const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
	return Buffer.concat([len, td, crc]);
}
function encodePNG(rgba, width, height) {
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
	const raw = Buffer.alloc((width * 4 + 1) * height);
	for (let y = 0; y < height; ++y) {
		raw[y * (width * 4 + 1)] = 0;
		Buffer.from(rgba.buffer, rgba.byteOffset + y * width * 4, width * 4).copy(raw, y * (width * 4 + 1) + 1);
	}
	return new Uint8Array(Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))
	]));
}

/** Makes bitmaps compact: raw RGBA becomes PNG, JPEG alpha planes become an alpha-only PNG. */
function compactBitmaps(movie) {
	for (const id in movie.characters) {
		const ch = movie.characters[id];
		if (ch.type !== 'bitmap') continue;
		if (ch.rgba) {
			ch.image = { mime: 'image/png', data: encodePNG(ch.rgba, ch.width, ch.height) };
			delete ch.rgba;
		}
		if (ch.alpha && ch.width && ch.height) {
			const n = ch.width * ch.height;
			const rgba = new Uint8Array(n * 4);
			for (let i = 0; i < n; ++i) rgba[i * 4 + 3] = ch.alpha[i];
			ch.alphaImage = { mime: 'image/png', data: encodePNG(rgba, ch.width, ch.height) };
			delete ch.alpha;
		}
	}
}

function htmlPage(name, movie, runtimeDir) {
	const esc = (s) => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
	return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<title>${esc(name)}</title>
<style>
	html, body { margin: 0; background: #222; }
	body { display: flex; align-items: center; justify-content: center; min-height: 100vh; }
	canvas { display: block; background: #fff; }
</style>
<script src="${runtimeDir}/flanvas.js"></script>
<script src="${runtimeDir}/swf/parser.js"></script>
<script src="${runtimeDir}/swf/avm1.js"></script>
<script src="${runtimeDir}/swf/player.js"></script>
<script src="${esc(name)}.flanvas.js"></script>
</head>
<body>
<canvas id="stage" width="${movie.width}" height="${movie.height}"></canvas>
<script>
flanvas.swf.play(${JSON.stringify(name)}, document.getElementById('stage')).catch(function (e) {
	document.body.textContent = 'Could not play this movie: ' + e.message;
});
</script>
</body>
</html>
`;
}

async function main() {
	const args = process.argv.slice(2);
	const opts = { out: null, name: null, info: false, json: false };
	const files = [];
	for (let i = 0; i < args.length; ++i) {
		const a = args[i];
		if (a === '-o' || a === '--out') opts.out = args[++i];
		else if (a === '--name') opts.name = args[++i];
		else if (a === '--info') opts.info = true;
		else if (a === '--json') opts.json = true;
		else if (a === '-h' || a === '--help') files.length = 0, opts.help = true;
		else files.push(a);
	}
	if (opts.help || files.length !== 1) {
		console.log('usage: node tools/swf2flanvas.js movie.swf [-o outdir] [--name name] [--json] [--info]');
		process.exit(opts.help ? 0 : 1);
	}
	const input = files[0];
	const movie = await SWF.parse(fs.readFileSync(input));
	const summary = SWF.summarize(movie);
	console.log(path.basename(input) + ': SWF ' + summary.swfVersion + ', ' + summary.size + ' px, ' + summary.frameRate + ' fps, ' + summary.frames + ' frame(s)');
	console.log('  characters: ' + (Object.entries(summary.characters).map(([k, v]) => v + ' ' + k).join(', ') || 'none'));
	if (Object.keys(movie.symbols).length) console.log('  symbols: ' + Object.keys(movie.symbols).join(', '));
	if (summary.warnings.length) {
		console.log('  not converted:');
		for (const w of summary.warnings) console.log('    - ' + w);
	}
	if (opts.info) return;

	const name = (opts.name || path.basename(input, path.extname(input))).replace(/[^\w.-]+/g, '_');
	const outDir = path.resolve(opts.out || name + '-flanvas');
	fs.mkdirSync(outDir, { recursive: true });
	compactBitmaps(movie);
	const data = SWF.serialize(movie);

	if (opts.json) {
		const file = path.join(outDir, name + '.flanvas.json');
		fs.writeFileSync(file, data);
		console.log('wrote ' + file);
		return;
	}
	const runtimeSrc = path.resolve(__dirname, '..', 'src');
	const runtimeDir = path.join(outDir, 'flanvas');
	fs.mkdirSync(path.join(runtimeDir, 'swf'), { recursive: true });
	for (const f of ['flanvas.js', 'swf/parser.js', 'swf/avm1.js', 'swf/player.js']) fs.copyFileSync(path.join(runtimeSrc, f), path.join(runtimeDir, f));
	fs.writeFileSync(path.join(outDir, name + '.flanvas.js'), 'FlanvasSWF.register(' + JSON.stringify(name) + ', ' + data + ');\n');
	fs.writeFileSync(path.join(outDir, name + '.html'), htmlPage(name, movie, 'flanvas'));
	console.log('wrote ' + path.join(outDir, name + '.html'));
}

if (require.main === module) main().catch(e => { console.error('swf2flanvas: ' + (e && e.message || e)); process.exit(1); });
module.exports = { encodePNG, compactBitmaps };
