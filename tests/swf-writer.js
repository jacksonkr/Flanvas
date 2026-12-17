/**
 * A minimal SWF writer used to build test fixtures.
 */
'use strict';
const zlib = require('zlib');

class BitWriter {
	constructor() { this.bytes = []; this.cur = 0; this.n = 0; }
	ub(v, bits) { for (let i = bits - 1; i >= 0; --i) { this.cur = (this.cur << 1) | ((v / Math.pow(2, i)) & 1); if (++this.n === 8) this.flush(); } return this; }
	sb(v, bits) { return this.ub(v < 0 ? v + Math.pow(2, bits) : v, bits); }
	flush() { if (this.n) { this.bytes.push((this.cur << (8 - this.n)) & 255); this.cur = 0; this.n = 0; } return this; }
	u8(v) { this.flush(); this.bytes.push(v & 255); return this; }
	u16(v) { return this.u8(v).u8(v >> 8); }
	u32(v) { return this.u16(v & 0xffff).u16(v >>> 16); }
	str(s) { for (const b of Buffer.from(s, 'utf8')) this.u8(b); return this.u8(0); }
	raw(b) { this.flush(); for (const x of b) this.bytes.push(x); return this; }
	buf() { this.flush(); return Buffer.from(this.bytes); }
}

function bitsFor(...vals) { let n = 1; for (const v of vals) { let a = Math.abs(v); let b = 1; while (a >= Math.pow(2, b - 1)) b++; n = Math.max(n, b + (v < 0 ? 0 : 0)); } return n + 1; }

function rect(w, x0, x1, y0, y1) { const n = bitsFor(x0, x1, y0, y1); w.ub(n, 5).sb(x0, n).sb(x1, n).sb(y0, n).sb(y1, n).flush(); return w; }

/** matrix: translate only (twips), optional scale */
function matrix(w, tx = 0, ty = 0, sx = null) {
	if (sx !== null) { const v = Math.round(sx * 65536); const n = bitsFor(v); w.ub(1, 1).ub(n, 5).sb(v, n).sb(v, n); } else w.ub(0, 1);
	w.ub(0, 1);
	const n = bitsFor(tx, ty);
	w.ub(n, 5).sb(tx, n).sb(ty, n).flush();
	return w;
}

function tag(code, body) {
	const w = new BitWriter();
	if (body.length < 63) w.u16((code << 6) | body.length);
	else w.u16((code << 6) | 63).u32(body.length);
	return Buffer.concat([w.buf(), body]);
}

/** DefineShape (v1) square with a solid fill, drawn with straight edges, plus one curve. */
function defineSquare(id, size, rgb) {
	const w = new BitWriter();
	w.u16(id);
	rect(w, 0, size, 0, size);
	w.u8(1).u8(0x00).u8(rgb[0]).u8(rgb[1]).u8(rgb[2]); // one solid fill
	w.u8(0); // no line styles
	w.ub(1, 4).ub(0, 4); // fill bits, line bits
	// style change: move to 0,0, fill1 = 1
	const n = bitsFor(0, 0);
	w.ub(0, 1).ub(0, 1).ub(0, 1).ub(1, 1).ub(0, 1).ub(1, 1).ub(n, 5).sb(0, n).sb(0, n).ub(1, 1);
	const edge = (dx, dy) => {
		const b = bitsFor(dx, dy);
		w.ub(1, 1).ub(1, 1).ub(b - 2, 4);
		if (dx && dy) w.ub(1, 1).sb(dx, b).sb(dy, b);
		else if (dy) w.ub(0, 1).ub(1, 1).sb(dy, b);
		else w.ub(0, 1).ub(0, 1).sb(dx, b);
	};
	edge(size, 0); edge(0, size);
	// curved edge back toward x=0
	const cb = bitsFor(size);
	w.ub(1, 1).ub(0, 1).ub(cb - 2, 4).sb(-size / 2, cb).sb(size / 4, cb).sb(-size / 2, cb).sb(-size / 4, cb);
	edge(0, -size);
	w.ub(0, 6); // end
	return tag(2, w.buf());
}

function placeObject2(depth, id, tx, ty, name, move = false) {
	const w = new BitWriter();
	w.u8((id !== null ? 0x02 : 0) | 0x04 | (name ? 0x20 : 0) | (move ? 0x01 : 0)).u16(depth);
	if (id !== null) w.u16(id);
	matrix(w, tx, ty);
	if (name) w.str(name);
	return tag(26, w.buf());
}

function removeObject2(depth) { return tag(28, new BitWriter().u16(depth).buf()); }
function showFrame() { return tag(1, Buffer.alloc(0)); }
function end() { return Buffer.from([0, 0]); }
function frameLabel(name) { return tag(43, new BitWriter().str(name).buf()); }
function doAction(bytes) { return tag(12, Buffer.from(bytes.concat([0]))); }
function background(r, g, b) { return tag(9, Buffer.from([r, g, b])); }

function defineSprite(id, frames, tags) {
	const w = new BitWriter().u16(id).u16(frames);
	return tag(39, Buffer.concat([w.buf(), ...tags, end()]));
}

/** DefineBitsLossless2, 32-bit ARGB, from rows of [a,r,g,b] */
function defineLossless2(id, width, height, argb) {
	const body = new BitWriter().u16(id).u8(5).u16(width).u16(height).buf();
	return tag(36, Buffer.concat([body, zlib.deflateSync(Buffer.from(argb))]));
}

function swf({ width = 200, height = 100, fps = 24, frames = 1, tags = [], compress = false, version = 10 }) {
	const hdr = new BitWriter();
	rect(hdr, 0, width * 20, 0, height * 20);
	hdr.u16(fps * 256).u16(frames);
	const body = Buffer.concat([hdr.buf(), ...tags, end()]);
	const head = Buffer.alloc(8);
	head.write(compress ? 'CWS' : 'FWS', 0, 'ascii');
	head[3] = version;
	head.writeUInt32LE(body.length + 8, 4);
	return Buffer.concat([head, compress ? zlib.deflateSync(body) : body]);
}

module.exports = { swf, tag, defineSquare, placeObject2, removeObject2, showFrame, frameLabel, doAction, background, defineSprite, defineLossless2, BitWriter };
