/**
 * Flanvas SWF parser.
 *
 * Reads a SWF file and produces a plain, JSON-friendly "movie" description
 * that src/swf/player.js turns into Flanvas display objects. Runs in browsers
 * (uses DecompressionStream for zlib) and in Node (uses the zlib module).
 *
 *   FlanvasSWF.parse(bytes) -> Promise<movie>
 *
 * What is converted: shapes (solid, gradient and bitmap fills, line styles),
 * morph shapes, sprites/movie clips and their timelines, bitmaps (JPEG, PNG,
 * GIF, lossless), embedded fonts and static text, edit text, buttons, frame
 * labels, filters, blend modes, sounds (MP3 and PCM), and a small subset of
 * ActionScript 1/2 (stop, play, gotoAndStop/Play, nextFrame, prevFrame,
 * getURL). ActionScript 3 bytecode is not executed: AS3 movies play their
 * timeline only.
 *
 * Copyright (c) 2026 Jackson Rollins and contributors. MIT license (see flanvas.js).
 */
(function (root, factory) {
	const api = factory();
	if (typeof module === 'object' && module.exports) module.exports = api;
	if (root) root.FlanvasSWF = Object.assign(root.FlanvasSWF || {}, api);
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this), function () {
'use strict';

const FORMAT = 'flanvas-swf';
const FORMAT_VERSION = 1;

/* ------------------------------------------------------------------ */
/* zlib                                                                */
/* ------------------------------------------------------------------ */

function isNode() { return typeof process !== 'undefined' && process.versions && process.versions.node && typeof require === 'function'; }

/** Inflates zlib data. Tolerates truncated streams in Node, as Flash does. */
async function inflate(bytes) {
	if (isNode()) {
		const zlib = require('zlib');
		return new Uint8Array(zlib.inflateSync(bytes, { finishFlush: zlib.constants.Z_SYNC_FLUSH }));
	}
	if (typeof DecompressionStream === 'undefined') throw new Error('This browser has no DecompressionStream; cannot read compressed SWF data');
	const ds = new DecompressionStream('deflate');
	const writer = ds.writable.getWriter();
	writer.write(bytes).catch(() => {});
	writer.close().catch(() => {});
	const chunks = [];
	const reader = ds.readable.getReader();
	let total = 0;
	try {
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			chunks.push(value); total += value.length;
		}
	} catch (e) {
		// truncated stream: keep what was decoded
		if (!total) throw e;
	}
	const out = new Uint8Array(total);
	let o = 0;
	for (const c of chunks) { out.set(c, o); o += c.length; }
	return out;
}

/* ------------------------------------------------------------------ */
/* bit/byte reader                                                     */
/* ------------------------------------------------------------------ */

const utf8 = typeof TextDecoder !== 'undefined' ? new TextDecoder('utf-8') : null;
const latin1 = typeof TextDecoder !== 'undefined' ? new TextDecoder('latin1') : null;

class Reader {
	constructor(bytes, pos = 0, end = bytes.length, swfVersion = 10) {
		this.b = bytes;
		this.pos = pos;
		this.end = end;
		this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		this.bitBuf = 0; this.bitPos = 0;
		this.version = swfVersion;
	}
	align() { this.bitPos = 0; }
	check(n) { if (this.pos + n > this.end) throw new RangeError('Read past end of SWF tag'); }
	u8() { this.align(); this.check(1); return this.b[this.pos++]; }
	u16() { this.align(); this.check(2); const v = this.view.getUint16(this.pos, true); this.pos += 2; return v; }
	s16() { this.align(); this.check(2); const v = this.view.getInt16(this.pos, true); this.pos += 2; return v; }
	u32() { this.align(); this.check(4); const v = this.view.getUint32(this.pos, true); this.pos += 4; return v; }
	s32() { this.align(); this.check(4); const v = this.view.getInt32(this.pos, true); this.pos += 4; return v; }
	f32() { this.align(); this.check(4); const v = this.view.getFloat32(this.pos, true); this.pos += 4; return v; }
	fixed8() { return this.s16() / 256; }
	fixed() { return this.s32() / 65536; }
	encU32() {
		let v = 0;
		for (let i = 0; i < 5; ++i) { const b = this.u8(); v += (b & 0x7f) * Math.pow(2, 7 * i); if (!(b & 0x80)) break; }
		return v;
	}
	bytes(n) { this.align(); this.check(n); const v = this.b.subarray(this.pos, this.pos + n); this.pos += n; return v; }
	rest() { return this.bytes(this.end - this.pos); }
	remaining() { return this.end - this.pos; }
	string() {
		this.align();
		let e = this.pos;
		while (e < this.end && this.b[e] !== 0) e++;
		const raw = this.b.subarray(this.pos, e);
		this.pos = Math.min(e + 1, this.end);
		return decodeString(raw, this.version);
	}
	ub(n) {
		let v = 0;
		for (let i = 0; i < n; ++i) {
			if (this.bitPos === 0) { this.check(1); this.bitBuf = this.b[this.pos++]; this.bitPos = 8; }
			this.bitPos--;
			v = v * 2 + ((this.bitBuf >> this.bitPos) & 1);
		}
		return v;
	}
	sb(n) { if (!n) return 0; const v = this.ub(n); return v >= Math.pow(2, n - 1) ? v - Math.pow(2, n) : v; }
	fb(n) { return this.sb(n) / 65536; }
	flag() { return this.ub(1) === 1; }

	rect() {
		this.align();
		const n = this.ub(5);
		const xMin = this.sb(n), xMax = this.sb(n), yMin = this.sb(n), yMax = this.sb(n);
		this.align();
		return { x: xMin / 20, y: yMin / 20, width: (xMax - xMin) / 20, height: (yMax - yMin) / 20 };
	}
	/** MATRIX as [a, b, c, d, tx, ty] with translation in twips. */
	matrixTwips() {
		this.align();
		let a = 1, b = 0, c = 0, d = 1;
		if (this.flag()) { const n = this.ub(5); a = this.fb(n); d = this.fb(n); }
		if (this.flag()) { const n = this.ub(5); b = this.fb(n); c = this.fb(n); }
		const n = this.ub(5);
		const tx = this.sb(n), ty = this.sb(n);
		this.align();
		return [a, b, c, d, tx, ty];
	}
	/** MATRIX for display objects: translation in pixels. */
	matrix() { const m = this.matrixTwips(); return [m[0], m[1], m[2], m[3], m[4] / 20, m[5] / 20]; }
	rgb() { return [this.u8(), this.u8(), this.u8(), 1]; }
	rgba() { const r = this.u8(), g = this.u8(), b = this.u8(), a = this.u8(); return [r, g, b, a / 255]; }
	argb() { const a = this.u8(), r = this.u8(), g = this.u8(), b = this.u8(); return [r, g, b, a / 255]; }
	/** CXFORM / CXFORMWITHALPHA as [rm, gm, bm, am, ro, go, bo, ao]. */
	cxform(withAlpha) {
		this.align();
		const hasAdd = this.flag(), hasMult = this.flag(), n = this.ub(4);
		const ct = [1, 1, 1, 1, 0, 0, 0, 0];
		if (hasMult) { ct[0] = this.sb(n) / 256; ct[1] = this.sb(n) / 256; ct[2] = this.sb(n) / 256; if (withAlpha) ct[3] = this.sb(n) / 256; }
		if (hasAdd) { ct[4] = this.sb(n); ct[5] = this.sb(n); ct[6] = this.sb(n); if (withAlpha) ct[7] = this.sb(n); }
		this.align();
		return ct;
	}
}

function decodeString(raw, version) {
	if (version >= 6 && utf8) return utf8.decode(raw);
	if (latin1) return latin1.decode(raw);
	let s = '';
	for (let i = 0; i < raw.length; ++i) s += String.fromCharCode(raw[i]);
	return s;
}

/* ------------------------------------------------------------------ */
/* shapes                                                              */
/* ------------------------------------------------------------------ */

const SPREAD = ['pad', 'reflect', 'repeat', 'pad'];
const CAPS = ['round', 'butt', 'square', 'round'];
const JOINS = ['round', 'bevel', 'miter', 'round'];

function readGradient(r, shapeVersion, focal) {
	r.align();
	const spread = SPREAD[r.ub(2)];
	const interp = r.ub(2) === 1 ? 'linearRGB' : 'rgb';
	const count = r.ub(4);
	const stops = [];
	for (let i = 0; i < count; ++i) {
		const ratio = r.u8();
		const c = shapeVersion >= 3 ? r.rgba() : r.rgb();
		stops.push([ratio / 255, c[0], c[1], c[2], c[3]]);
	}
	const g = { spread, interp, stops };
	if (focal) g.focal = r.fixed8();
	return g;
}

/** Converts a SWF twips matrix for gradients (gradient square -> shape) to pixels. */
function gradientMatrix(m) { return [m[0], m[1], m[2], m[3], m[4] / 20, m[5] / 20]; }
/** Bitmap fill matrices map bitmap pixels to shape twips. */
function bitmapMatrix(m) { return [m[0] / 20, m[1] / 20, m[2] / 20, m[3] / 20, m[4] / 20, m[5] / 20]; }

function readFillStyle(r, shapeVersion) {
	const type = r.u8();
	if (type === 0x00) {
		const c = shapeVersion >= 3 ? r.rgba() : r.rgb();
		return { type: 'solid', r: c[0], g: c[1], b: c[2], a: c[3] };
	}
	if (type === 0x10 || type === 0x12 || type === 0x13) {
		const m = r.matrixTwips();
		const g = readGradient(r, shapeVersion, type === 0x13);
		return { type: type === 0x10 ? 'linear' : 'radial', matrix: gradientMatrix(m), stops: g.stops, spread: g.spread, interp: g.interp, focal: g.focal || 0 };
	}
	if (type >= 0x40 && type <= 0x43) {
		const id = r.u16();
		const m = r.matrixTwips();
		return { type: 'bitmap', id, matrix: bitmapMatrix(m), repeat: type === 0x40 || type === 0x42, smooth: type === 0x40 || type === 0x41 };
	}
	throw new Error('Unknown fill style type 0x' + type.toString(16));
}

function readFillStyles(r, shapeVersion) {
	let n = r.u8();
	if (n === 0xff && shapeVersion >= 2) n = r.u16();
	const out = [];
	for (let i = 0; i < n; ++i) out.push(readFillStyle(r, shapeVersion));
	return out;
}

function readLineStyles(r, shapeVersion) {
	let n = r.u8();
	if (n === 0xff && shapeVersion >= 2) n = r.u16();
	const out = [];
	for (let i = 0; i < n; ++i) {
		const width = r.u16() / 20;
		if (shapeVersion >= 4) {
			r.align();
			const startCap = r.ub(2), join = r.ub(2), hasFill = r.flag();
			const noH = r.flag(), noV = r.flag();
			r.flag(); /* pixel hinting */ r.ub(5);
			const noClose = r.flag();
			r.ub(2); /* end cap: canvas has one cap style */
			const miterLimit = join === 2 ? r.fixed8() : 3;
			const fill = hasFill ? readFillStyle(r, shapeVersion) : (c => ({ type: 'solid', r: c[0], g: c[1], b: c[2], a: c[3] }))(r.rgba());
			out.push({ width, fill, caps: CAPS[startCap], joints: JOINS[join], miterLimit, scaleMode: noH && noV ? 'none' : noH ? 'vertical' : noV ? 'horizontal' : 'normal', noClose });
		} else {
			const c = shapeVersion >= 3 ? r.rgba() : r.rgb();
			out.push({ width, fill: { type: 'solid', r: c[0], g: c[1], b: c[2], a: c[3] }, caps: 'round', joints: 'round', miterLimit: 3, scaleMode: 'normal' });
		}
	}
	return out;
}

/**
 * Reads SHAPE records. Returns an array of style-change records
 * {s:1, f0, f1, l, fills, lines} and edge records {x1, y1, x2, y2, cx, cy}
 * with absolute twip coordinates (cx/cy only on curves).
 */
function readShapeRecords(r, shapeVersion, morph) {
	r.align();
	let fillBits = r.ub(4), lineBits = r.ub(4);
	const recs = [];
	let x = 0, y = 0;
	for (;;) {
		if (r.flag()) {
			if (r.flag()) {
				const n = r.ub(4) + 2;
				let dx = 0, dy = 0;
				if (r.flag()) { dx = r.sb(n); dy = r.sb(n); }
				else if (r.flag()) dy = r.sb(n);
				else dx = r.sb(n);
				recs.push({ x1: x, y1: y, x2: x + dx, y2: y + dy });
				x += dx; y += dy;
			} else {
				const n = r.ub(4) + 2;
				const cdx = r.sb(n), cdy = r.sb(n), adx = r.sb(n), ady = r.sb(n);
				const cx = x + cdx, cy = y + cdy;
				recs.push({ x1: x, y1: y, cx, cy, x2: cx + adx, y2: cy + ady });
				x = cx + adx; y = cy + ady;
			}
		} else {
			const newStyles = r.flag(), hasLine = r.flag(), hasF1 = r.flag(), hasF0 = r.flag(), hasMove = r.flag();
			if (!newStyles && !hasLine && !hasF1 && !hasF0 && !hasMove) break;
			const rec = { s: 1 };
			if (hasMove) { const n = r.ub(5); x = r.sb(n); y = r.sb(n); rec.mx = x; rec.my = y; }
			if (hasF0) rec.f0 = r.ub(fillBits);
			if (hasF1) rec.f1 = r.ub(fillBits);
			if (hasLine) rec.l = r.ub(lineBits);
			if (newStyles && !morph && shapeVersion >= 2) {
				rec.fills = readFillStyles(r, shapeVersion);
				rec.lines = readLineStyles(r, shapeVersion);
				r.align();
				fillBits = r.ub(4); lineBits = r.ub(4);
			}
			recs.push(rec);
		}
	}
	r.align();
	return recs;
}

function fmt(twips) { return twips / 20; }
function key(x, y) { return x + ',' + y; }

function edgeD(e) {
	return e.cx === undefined ? 'L' + fmt(e.x2) + ' ' + fmt(e.y2) : 'Q' + fmt(e.cx) + ' ' + fmt(e.cy) + ' ' + fmt(e.x2) + ' ' + fmt(e.y2);
}

/** Joins fill edges into closed contours. */
function joinFillEdges(edges) {
	const byStart = new Map();
	edges.forEach((e, i) => {
		const k = key(e.x1, e.y1);
		const list = byStart.get(k);
		if (list) list.push(i); else byStart.set(k, [i]);
	});
	const used = new Uint8Array(edges.length);
	const parts = [];
	for (let i = 0; i < edges.length; ++i) {
		if (used[i]) continue;
		let e = edges[i];
		used[i] = 1;
		const start = key(e.x1, e.y1);
		parts.push('M' + fmt(e.x1) + ' ' + fmt(e.y1) + edgeD(e));
		for (;;) {
			const k = key(e.x2, e.y2);
			if (k === start) { parts.push('Z'); break; }
			const list = byStart.get(k);
			let next = -1;
			if (list) for (const j of list) if (!used[j]) { next = j; break; }
			if (next < 0) break;
			used[next] = 1;
			e = edges[next];
			parts.push(edgeD(e));
		}
	}
	return parts.join('');
}

function lineEdgesD(edges, noClose) {
	const parts = [];
	let lastX = null, lastY = null, startX = 0, startY = 0;
	for (const e of edges) {
		if (e.x1 !== lastX || e.y1 !== lastY) {
			parts.push('M' + fmt(e.x1) + ' ' + fmt(e.y1));
			startX = e.x1; startY = e.y1;
		}
		parts.push(edgeD(e));
		lastX = e.x2; lastY = e.y2;
		if (!noClose && lastX === startX && lastY === startY) { parts.push('Z'); }
	}
	return parts.join('');
}

/**
 * Turns shape records into drawable paths:
 *   [{fill: style, d: 'M..'}, {line: lineStyle, d: 'M..'}, ...] in paint order.
 */
function buildShape(records, fillStyles, lineStyles) {
	const out = [];
	let fills = fillStyles || [], lines = lineStyles || [];
	let fillEdges = [], lineEdges = [];
	let f0 = 0, f1 = 0, l = 0;
	const flush = () => {
		for (let i = 1; i <= fills.length; ++i) {
			const e = fillEdges[i];
			if (e && e.length && fills[i - 1]) out.push({ fill: fills[i - 1], d: joinFillEdges(e) });
		}
		for (let i = 1; i <= lines.length; ++i) {
			const e = lineEdges[i];
			if (e && e.length && lines[i - 1]) out.push({ line: lines[i - 1], d: lineEdgesD(e, lines[i - 1].noClose) });
		}
		fillEdges = []; lineEdges = [];
	};
	for (const rec of records) {
		if (rec.s) {
			if (rec.fills) {
				flush();
				fills = rec.fills; lines = rec.lines;
				f0 = f1 = l = 0;
			}
			if (rec.f0 !== undefined) f0 = rec.f0;
			if (rec.f1 !== undefined) f1 = rec.f1;
			if (rec.l !== undefined) l = rec.l;
			continue;
		}
		if (f1) (fillEdges[f1] || (fillEdges[f1] = [])).push(rec);
		if (f0) (fillEdges[f0] || (fillEdges[f0] = [])).push({ x1: rec.x2, y1: rec.y2, x2: rec.x1, y2: rec.y1, cx: rec.cx, cy: rec.cy });
		if (l) (lineEdges[l] || (lineEdges[l] = [])).push(rec);
	}
	flush();
	return out;
}

/* --- morph shapes --- */

function lerp(a, b, t) { return a + (b - a) * t; }

function readMorphFillStyle(r) {
	const type = r.u8();
	if (type === 0x00) {
		const a = r.rgba(), b = r.rgba();
		return { type: 'solid', start: a, end: b };
	}
	if (type === 0x10 || type === 0x12 || type === 0x13) {
		const m0 = gradientMatrix(r.matrixTwips()), m1 = gradientMatrix(r.matrixTwips());
		const head = r.u8();
		const spread = SPREAD[head >> 6], n = head & 0x0f;
		const stops = [];
		for (let i = 0; i < n; ++i) {
			const r0 = r.u8(), c0 = r.rgba(), r1 = r.u8(), c1 = r.rgba();
			stops.push([r0 / 255, c0, r1 / 255, c1]);
		}
		const g = { type: type === 0x10 ? 'linear' : 'radial', matrix: [m0, m1], stops, spread };
		if (type === 0x13) g.focal = [r.fixed8(), r.fixed8()];
		return g;
	}
	if (type >= 0x40 && type <= 0x43) {
		const id = r.u16();
		const m0 = bitmapMatrix(r.matrixTwips()), m1 = bitmapMatrix(r.matrixTwips());
		return { type: 'bitmap', id, matrix: [m0, m1], repeat: type === 0x40 || type === 0x42, smooth: type === 0x40 || type === 0x41 };
	}
	throw new Error('Unknown morph fill style 0x' + type.toString(16));
}

function readMorphLineStyles(r, version) {
	let n = r.u8();
	if (n === 0xff) n = r.u16();
	const out = [];
	for (let i = 0; i < n; ++i) {
		const w0 = r.u16() / 20, w1 = r.u16() / 20;
		if (version === 2) {
			r.align();
			const startCap = r.ub(2), join = r.ub(2), hasFill = r.flag(), noH = r.flag(), noV = r.flag();
			r.flag(); r.ub(5);
			const noClose = r.flag();
			r.ub(2);
			const miterLimit = join === 2 ? r.fixed8() : 3;
			const fill = hasFill ? readMorphFillStyle(r) : { type: 'solid', start: r.rgba(), end: r.rgba() };
			out.push({ width: [w0, w1], fill, caps: CAPS[startCap], joints: JOINS[join], miterLimit, scaleMode: noH && noV ? 'none' : noH ? 'vertical' : noV ? 'horizontal' : 'normal', noClose });
		} else {
			out.push({ width: [w0, w1], fill: { type: 'solid', start: r.rgba(), end: r.rgba() }, caps: 'round', joints: 'round', miterLimit: 3, scaleMode: 'normal' });
		}
	}
	return out;
}

function lerpMatrix(a, b, t) { return a.map((v, i) => lerp(v, b[i], t)); }
function lerpColor(a, b, t) { return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t), lerp(a[3], b[3], t)]; }

function morphFillAt(f, t) {
	if (f.type === 'solid') { const c = lerpColor(f.start, f.end, t); return { type: 'solid', r: c[0], g: c[1], b: c[2], a: c[3] }; }
	if (f.type === 'bitmap') return { type: 'bitmap', id: f.id, matrix: lerpMatrix(f.matrix[0], f.matrix[1], t), repeat: f.repeat, smooth: f.smooth };
	return {
		type: f.type, matrix: lerpMatrix(f.matrix[0], f.matrix[1], t), spread: f.spread, interp: 'rgb',
		focal: f.focal ? lerp(f.focal[0], f.focal[1], t) : 0,
		stops: f.stops.map(s => { const c = lerpColor(s[1], s[3], t); return [lerp(s[0], s[2], t), c[0], c[1], c[2], c[3]]; })
	};
}

/** Builds the paths of a morph shape at ratio t (0..1). */
function buildMorph(ch, t) {
	const fills = ch.fills.map(f => morphFillAt(f, t));
	const lines = ch.lines.map(l => Object.assign({}, l, { width: lerp(l.width[0], l.width[1], t), fill: morphFillAt(l.fill, t) }));
	const recs = [];
	let j = 0;
	const end = ch.endEdges;
	for (const rec of ch.startRecords) {
		if (rec.s) { recs.push(rec); continue; }
		const e = end[j++] || rec;
		const curved = rec.cx !== undefined || e.cx !== undefined;
		const r = {
			x1: Math.round(lerp(rec.x1, e.x1, t)), y1: Math.round(lerp(rec.y1, e.y1, t)),
			x2: Math.round(lerp(rec.x2, e.x2, t)), y2: Math.round(lerp(rec.y2, e.y2, t))
		};
		if (curved) {
			const scx = rec.cx !== undefined ? rec.cx : (rec.x1 + rec.x2) / 2, scy = rec.cy !== undefined ? rec.cy : (rec.y1 + rec.y2) / 2;
			const ecx = e.cx !== undefined ? e.cx : (e.x1 + e.x2) / 2, ecy = e.cy !== undefined ? e.cy : (e.y1 + e.y2) / 2;
			r.cx = Math.round(lerp(scx, ecx, t)); r.cy = Math.round(lerp(scy, ecy, t));
		}
		recs.push(r);
	}
	// Endpoints are rounded to whole twips so the edges still join after interpolation.
	return buildShape(recs, fills, lines);
}

/* ------------------------------------------------------------------ */
/* bitmaps                                                             */
/* ------------------------------------------------------------------ */

function imageType(b) {
	if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
	if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'image/gif';
	return 'image/jpeg';
}

/**
 * Rebuilds a JPEG stream: removes the stray EOI/SOI pairs Flash put between
 * the tables and the image data, which browsers refuse to decode.
 */
function cleanJpeg(b) {
	const out = [];
	let i = 0;
	const n = b.length;
	let wroteSOI = false;
	while (i < n) {
		if (b[i] !== 0xff) { i++; continue; }
		const m = b[i + 1];
		if (m === 0xd8) { if (!wroteSOI) { out.push(b.subarray(i, i + 2)); wroteSOI = true; } i += 2; continue; }
		if (m === 0xd9) { i += 2; continue; }
		if (m === 0xff) { i++; continue; }
		if (m >= 0xd0 && m <= 0xd7 || m === 0x01) { out.push(b.subarray(i, i + 2)); i += 2; continue; }
		const len = (b[i + 2] << 8) | b[i + 3];
		if (m === 0xda) {
			// start of scan: copy header then entropy-coded data until the next real marker
			let j = i + 2 + len;
			while (j < n - 1 && !(b[j] === 0xff && b[j + 1] !== 0x00 && !(b[j + 1] >= 0xd0 && b[j + 1] <= 0xd7))) j++;
			if (j >= n - 1) j = n;
			out.push(b.subarray(i, j));
			i = j;
			continue;
		}
		out.push(b.subarray(i, i + 2 + len));
		i += 2 + len;
	}
	out.push(new Uint8Array([0xff, 0xd9]));
	let total = 0;
	for (const p of out) total += p.length;
	const res = new Uint8Array(total);
	let o = 0;
	for (const p of out) { res.set(p, o); o += p.length; }
	return res;
}

function imageSize(b, mime) {
	if (mime === 'image/png') return { width: (b[16] << 24 | b[17] << 16 | b[18] << 8 | b[19]) >>> 0, height: (b[20] << 24 | b[21] << 16 | b[22] << 8 | b[23]) >>> 0 };
	if (mime === 'image/gif') return { width: b[6] | b[7] << 8, height: b[8] | b[9] << 8 };
	let i = 2;
	while (i < b.length - 8) {
		if (b[i] !== 0xff) { i++; continue; }
		const m = b[i + 1];
		if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
			return { height: b[i + 5] << 8 | b[i + 6], width: b[i + 7] << 8 | b[i + 8] };
		}
		if (m === 0xd8 || m === 0xd9 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
		i += 2 + (b[i + 2] << 8 | b[i + 3]);
	}
	return { width: 0, height: 0 };
}

async function decodeLossless(r, version, id) {
	const format = r.u8(), width = r.u16(), height = r.u16();
	const tableSize = format === 3 ? r.u8() + 1 : 0;
	const data = await inflate(r.rest());
	const rgba = new Uint8Array(width * height * 4);
	const alpha = version === 2;
	if (format === 3) {
		const entry = alpha ? 4 : 3;
		const table = data.subarray(0, tableSize * entry);
		const rowSize = (width + 3) & ~3;
		const px = data.subarray(tableSize * entry);
		for (let y = 0; y < height; ++y) {
			for (let x = 0; x < width; ++x) {
				const idx = px[y * rowSize + x] * entry;
				const o = (y * width + x) * 4;
				rgba[o] = table[idx]; rgba[o + 1] = table[idx + 1]; rgba[o + 2] = table[idx + 2];
				rgba[o + 3] = alpha ? table[idx + 3] : 255;
			}
		}
	} else if (format === 4) {
		const rowSize = (width * 2 + 3) & ~3;
		for (let y = 0; y < height; ++y) {
			for (let x = 0; x < width; ++x) {
				const p = y * rowSize + x * 2;
				const v = (data[p] << 8) | data[p + 1];
				const o = (y * width + x) * 4;
				rgba[o] = ((v >> 10) & 31) * 255 / 31; rgba[o + 1] = ((v >> 5) & 31) * 255 / 31; rgba[o + 2] = (v & 31) * 255 / 31; rgba[o + 3] = 255;
			}
		}
	} else if (format === 5) {
		for (let i = 0, n = width * height; i < n; ++i) {
			const p = i * 4;
			rgba[p] = data[p + 1]; rgba[p + 1] = data[p + 2]; rgba[p + 2] = data[p + 3];
			rgba[p + 3] = alpha ? data[p] : 255;
		}
	} else {
		throw new Error('Unknown lossless bitmap format ' + format);
	}
	if (alpha) unpremultiply(rgba);
	return { type: 'bitmap', width, height, rgba };
}

function unpremultiply(rgba) {
	for (let i = 0; i < rgba.length; i += 4) {
		const a = rgba[i + 3];
		if (a && a < 255) {
			rgba[i] = Math.min(255, Math.round(rgba[i] * 255 / a));
			rgba[i + 1] = Math.min(255, Math.round(rgba[i + 1] * 255 / a));
			rgba[i + 2] = Math.min(255, Math.round(rgba[i + 2] * 255 / a));
		}
	}
}

function jpegCharacter(data) {
	const mime = imageType(data);
	const bytes = mime === 'image/jpeg' ? cleanJpeg(data) : data;
	const size = imageSize(bytes, mime);
	return { type: 'bitmap', width: size.width, height: size.height, image: { mime, data: bytes } };
}

/* ------------------------------------------------------------------ */
/* filters and blend modes                                             */
/* ------------------------------------------------------------------ */

const BLEND = [null, 'normal', 'layer', 'multiply', 'screen', 'lighten', 'darken', 'difference', 'add', 'subtract', 'invert', 'alpha', 'erase', 'overlay', 'hardlight'];

function readFilters(r, warn) {
	const n = r.u8();
	const out = [];
	for (let i = 0; i < n; ++i) {
		const id = r.u8();
		switch (id) {
			case 0: { // drop shadow
				const color = r.rgba();
				const blurX = r.fixed(), blurY = r.fixed(), angle = r.fixed(), distance = r.fixed(), strength = r.fixed8();
				const inner = r.flag(), knockout = r.flag(); r.flag(); const quality = r.ub(5);
				out.push({ type: 'dropShadow', color, blurX, blurY, angle: angle * 180 / Math.PI, distance, strength, inner, knockout, quality });
				break;
			}
			case 1: { const blurX = r.fixed(), blurY = r.fixed(); const quality = r.ub(5); r.ub(3); out.push({ type: 'blur', blurX, blurY, quality }); break; }
			case 2: { // glow
				const color = r.rgba();
				const blurX = r.fixed(), blurY = r.fixed(), strength = r.fixed8();
				const inner = r.flag(), knockout = r.flag(); r.flag(); const quality = r.ub(5);
				out.push({ type: 'glow', color, blurX, blurY, strength, inner, knockout, quality });
				break;
			}
			case 3: r.rgba(); r.rgba(); r.fixed(); r.fixed(); r.fixed(); r.fixed(); r.fixed8(); r.u8(); warn('bevel filter'); break;
			case 4: case 7: {
				const c = r.u8();
				for (let k = 0; k < c; ++k) r.rgba();
				for (let k = 0; k < c; ++k) r.u8();
				r.fixed(); r.fixed(); r.fixed(); r.fixed(); r.fixed8(); r.u8();
				warn(id === 4 ? 'gradient glow filter' : 'gradient bevel filter');
				break;
			}
			case 5: {
				const mx = r.u8(), my = r.u8();
				r.f32(); r.f32();
				for (let k = 0; k < mx * my; ++k) r.f32();
				r.rgba(); r.u8();
				warn('convolution filter');
				break;
			}
			case 6: { const m = []; for (let k = 0; k < 20; ++k) m.push(r.f32()); out.push({ type: 'colorMatrix', matrix: m }); break; }
			default: throw new Error('Unknown filter ' + id);
		}
	}
	return out;
}

/* ------------------------------------------------------------------ */
/* AVM1 actions (subset)                                               */
/* ------------------------------------------------------------------ */


/**
 * Converts AVM1 bytecode to simple timeline commands when it only uses these:
 *   ['stop'] ['play'] ['next'] ['prev'] ['goto', frame|label, play] ['url', url, target]
 *   ['target', path] ['stopSounds']
 * Any other script is kept as bytecode, ['avm1', bytes], for the interpreter (avm1.js).
 */
function parseActions(r, end, warn) {
	const start = r.pos;
	let complex = false;
	const out = [];
	let pool = [];
	let stack = [];
	while (r.pos < end) {
		const code = r.u8();
		if (code === 0) break;
		const len = code >= 0x80 ? r.u16() : 0;
		const next = r.pos + len;
		try {
			switch (code) {
				case 0x04: out.push(['next']); break;
				case 0x05: out.push(['prev']); break;
				case 0x06: out.push(['play']); break;
				case 0x07: out.push(['stop']); break;
				case 0x08: break; // toggle quality
				case 0x09: out.push(['stopSounds']); break;
				case 0x81: out.push(['goto', r.u16() + 1, false]); break;
				case 0x8c: out.push(['goto', r.string(), false]); break;
				case 0x83: {
					const url = r.string(), target = r.string();
					if (/^fscommand:/i.test(url)) warn('fscommand'); else out.push(['url', url, target]);
					break;
				}
				case 0x8b: out.push(['target', r.string()]); break;
				case 0x88: { const n = r.u16(); pool = []; for (let i = 0; i < n; ++i) pool.push(r.string()); break; }
				case 0x96: {
					while (r.pos < next) {
						const t = r.u8();
						switch (t) {
							case 0: stack.push(r.string()); break;
							case 1: stack.push(r.f32()); break;
							case 2: stack.push(null); break;
							case 3: stack.push(undefined); break;
							case 4: r.u8(); stack.push(undefined); break;
							case 5: stack.push(!!r.u8()); break;
							case 6: { const hi = r.bytes(4), lo = r.bytes(4); const b = new Uint8Array(8); b.set(lo, 0); b.set(hi, 4); stack.push(new DataView(b.buffer).getFloat64(0, true)); break; }
							case 7: stack.push(r.s32()); break;
							case 8: stack.push(pool[r.u8()]); break;
							case 9: stack.push(pool[r.u16()]); break;
							default: r.pos = next;
						}
					}
					break;
				}
				case 0x17: stack.pop(); break; // pop
				case 0x9f: {
					const flags = r.u8();
					const bias = flags & 2 ? r.u16() : 0;
					const f = stack.pop();
					if (typeof f === 'number') out.push(['goto', Math.floor(f) + bias, !!(flags & 1)]);
					else if (typeof f === 'string' && f) {
						const n = Number(f);
						out.push(['goto', isNaN(n) ? f.replace(/^.*:/, '') : n + bias, !!(flags & 1)]);
					} else warn('computed gotoFrame');
					break;
				}
				default:
					complex = true;
			}
		} catch (e) {
			complex = true;
		}
		if (complex) break;
		r.pos = next;
	}
	if (complex) {
		r.pos = end;
		return [['avm1', copyBytes(r.b, start, end)]];
	}
	return out;
}

const CLIP_EVENTS = ['load', 'enterFrame', 'unload', 'mouseMove', 'mouseDown', 'mouseUp', 'keyDown', 'keyUp', 'data',
	'initialize', 'press', 'release', 'releaseOutside', 'rollOver', 'rollOut', 'dragOver', 'dragOut', 'keyPress', 'construct'];

/** onClipEvent / on() handlers attached to a placed instance (PlaceObject2/3). */
function readClipActions(r, end, version) {
	const flags = () => version >= 6 ? r.u32() : r.u16();
	r.u16(); // reserved
	flags(); // all events
	const out = [];
	while (r.pos < end) {
		const f = flags();
		if (!f) break;
		const size = r.u32();
		const actionEnd = r.pos + size;
		const events = CLIP_EVENTS.filter((name, bit) => f & (1 << bit));
		let key;
		if (f & (1 << 17)) key = r.u8();
		out.push({ events, key, actions: [['avm1', copyBytes(r.b, r.pos, actionEnd)]] });
		r.pos = actionEnd;
	}
	return out;
}

/* ------------------------------------------------------------------ */
/* fonts and text                                                      */
/* ------------------------------------------------------------------ */

const GLYPH_FILL = [{ type: 'solid', r: 0, g: 0, b: 0, a: 1 }];

function glyphPath(r) {
	const recs = readShapeRecords(r, 1, false);
	const paths = buildShape(recs, GLYPH_FILL, []);
	return paths.map(p => p.d).join('');
}

function readFont1(r, end, id) {
	const start = r.pos;
	const first = r.u16();
	const n = first / 2;
	const offsets = [first];
	for (let i = 1; i < n; ++i) offsets.push(r.u16());
	const glyphs = [];
	for (let i = 0; i < n; ++i) {
		r.pos = start + offsets[i];
		r.end = i + 1 < n ? start + offsets[i + 1] : end;
		glyphs.push(glyphPath(r));
	}
	r.end = end;
	return { type: 'font', name: '', bold: false, italic: false, emTwips: 1024, glyphs, codes: [], advances: null, ascent: 0, descent: 0, leading: 0 };
}

function readFont2(r, end, id, version) {
	const hasLayout = r.flag(); r.flag(); r.flag(); r.flag();
	const wideOffsets = r.flag(), wideCodes = r.flag(), italic = r.flag(), bold = r.flag();
	r.u8(); // language
	const nameLen = r.u8();
	const name = decodeString(r.bytes(nameLen), 6).replace(/\0+$/, '');
	const n = r.u16();
	const tableStart = r.pos;
	const offsets = [];
	for (let i = 0; i < n; ++i) offsets.push(wideOffsets ? r.u32() : r.u16());
	const codeTableOffset = n > 0 ? (wideOffsets ? r.u32() : r.u16()) : 0;
	const glyphs = [];
	for (let i = 0; i < n; ++i) {
		r.pos = tableStart + offsets[i];
		r.end = i + 1 < n ? tableStart + offsets[i + 1] : tableStart + codeTableOffset;
		try { glyphs.push(glyphPath(r)); } catch (e) { glyphs.push(''); }
	}
	r.end = end;
	r.pos = tableStart + codeTableOffset;
	const codes = [];
	for (let i = 0; i < n; ++i) codes.push(wideCodes ? r.u16() : r.u8());
	const font = { type: 'font', name, bold, italic, emTwips: version === 3 ? 20480 : 1024, glyphs, codes, advances: null, ascent: 0, descent: 0, leading: 0 };
	if (hasLayout && r.remaining() >= 6) {
		font.ascent = r.u16(); font.descent = r.u16(); font.leading = r.s16();
		font.advances = [];
		for (let i = 0; i < n; ++i) font.advances.push(r.s16());
	}
	return font;
}

function readText(r, version) {
	const bounds = r.rect();
	const matrix = r.matrix();
	const glyphBits = r.u8(), advanceBits = r.u8();
	const records = [];
	let font = null, color = [0, 0, 0, 1], x = 0, y = 0, height = 12;
	for (;;) {
		const flags = r.u8();
		if (!flags) break;
		if (flags & 0x08) font = r.u16();
		if (flags & 0x04) color = version === 2 ? r.rgba() : r.rgb();
		if (flags & 0x01) x = r.s16() / 20;
		if (flags & 0x02) y = r.s16() / 20;
		if (flags & 0x08) height = r.u16() / 20;
		const count = r.u8();
		const glyphs = [];
		let gx = x;
		for (let i = 0; i < count; ++i) {
			const index = r.ub(glyphBits), adv = r.sb(advanceBits);
			glyphs.push([index, gx]);
			gx += adv / 20;
		}
		r.align();
		records.push({ font, color, y, height, glyphs });
		x = gx;
	}
	return { type: 'text', bounds, matrix, records };
}

function readEditText(r, version) {
	const bounds = r.rect();
	const f1 = r.u8(), f2 = r.u8();
	const has = (b, f) => !!(b & f);
	const t = {
		type: 'edittext', bounds,
		wordWrap: has(f1, 0x40), multiline: has(f1, 0x20), password: has(f1, 0x10), readOnly: has(f1, 0x08),
		autoSize: has(f2, 0x40), noSelect: has(f2, 0x10), border: has(f2, 0x08), html: has(f2, 0x02), useOutlines: has(f2, 0x01),
		text: '', color: [0, 0, 0, 1], size: 12, align: 'left', leftMargin: 0, rightMargin: 0, indent: 0, leading: 0, font: null, fontClass: null
	};
	if (has(f1, 0x01)) t.font = r.u16();
	if (has(f2, 0x80)) t.fontClass = r.string();
	if (has(f1, 0x01) || has(f2, 0x80)) t.size = r.u16() / 20;
	if (has(f1, 0x04)) t.color = r.rgba();
	if (has(f1, 0x02)) t.maxChars = r.u16();
	if (has(f2, 0x20)) {
		t.align = ['left', 'right', 'center', 'justify'][r.u8()] || 'left';
		t.leftMargin = r.u16() / 20; t.rightMargin = r.u16() / 20; t.indent = r.u16() / 20; t.leading = r.s16() / 20;
	}
	t.variableName = r.string();
	if (has(f1, 0x80)) t.text = r.string();
	return t;
}

/* ------------------------------------------------------------------ */
/* sound                                                               */
/* ------------------------------------------------------------------ */

const RATES = [5512, 11025, 22050, 44100];

function wav(pcm, rate, bits, channels, littleEndian) {
	const out = new Uint8Array(44 + pcm.length);
	const v = new DataView(out.buffer);
	const str = (o, s) => { for (let i = 0; i < s.length; ++i) out[o + i] = s.charCodeAt(i); };
	str(0, 'RIFF'); v.setUint32(4, 36 + pcm.length, true); str(8, 'WAVE');
	str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, channels, true);
	v.setUint32(24, rate, true); v.setUint32(28, rate * channels * bits / 8, true); v.setUint16(32, channels * bits / 8, true); v.setUint16(34, bits, true);
	str(36, 'data'); v.setUint32(40, pcm.length, true);
	out.set(pcm, 44);
	return out;
}

function soundData(format, rate, size, stereo, data, warn) {
	if (format === 2) return { mime: 'audio/mpeg', data };
	if (format === 0 || format === 3) {
		// 8-bit PCM is unsigned, 16-bit is little endian; both are what WAV expects
		return { mime: 'audio/wav', data: wav(data, RATES[rate], size ? 16 : 8, stereo ? 2 : 1) };
	}
	warn(['', 'ADPCM', '', '', 'Nellymoser 16kHz', 'Nellymoser 8kHz', 'Nellymoser', '', '', '', '', 'Speex'][format] + ' sound');
	return null;
}

/* ------------------------------------------------------------------ */
/* main parser                                                         */
/* ------------------------------------------------------------------ */

async function readHeader(bytes) {
	if (bytes.length < 8) throw new Error('Not a SWF file (too short)');
	const sig = String.fromCharCode(bytes[0], bytes[1], bytes[2]);
	const version = bytes[3];
	const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(4, true);
	let body;
	if (sig === 'FWS') body = bytes.subarray(8);
	else if (sig === 'CWS') body = await inflate(bytes.subarray(8));
	else if (sig === 'ZWS') throw new Error('LZMA-compressed SWF (ZWS) is not supported yet. Re-export it uncompressed or with zlib compression.');
	else throw new Error('Not a SWF file (signature "' + sig + '")');
	return { version, length, body };
}

/**
 * Parses SWF bytes (ArrayBuffer, Uint8Array or Node Buffer) into a movie description.
 */
async function parse(input) {
	const bytes = input instanceof Uint8Array ? input : new Uint8Array(input.buffer ? input.buffer.slice(input.byteOffset || 0, (input.byteOffset || 0) + input.byteLength) : input);
	const header = await readHeader(bytes);
	const r = new Reader(header.body, 0, header.body.length, header.version);
	const frameSize = r.rect();
	const frameRate = r.u16() / 256; // 8.8 fixed point
	const frameCount = r.u16();

	const warnings = new Map();
	const warn = (msg) => warnings.set(msg, (warnings.get(msg) || 0) + 1);

	const movie = {
		format: FORMAT, formatVersion: FORMAT_VERSION,
		swfVersion: header.version,
		x: frameSize.x, y: frameSize.y, width: frameSize.width, height: frameSize.height,
		frameRate: frameRate || 24, frameCount,
		backgroundColor: null,
		as3: false,
		characters: {},
		symbols: {},
		timeline: null,
		warnings: []
	};
	const ctx = { movie, warn, version: header.version, jpegTables: null };
	movie.timeline = await readTimeline(r, r.end, ctx, frameCount, 'main');
	movie.warnings = Array.from(warnings.entries()).map(([m, n]) => n > 1 ? m + ' (x' + n + ')' : m);
	return movie;
}

async function readTimeline(r, end, ctx, frameCount, timelineId) {
	const { movie, warn } = ctx;
	const frames = [];
	let cur = { ops: [] };
	const stream = { blocks: [], firstFrame: 0, head: null };

	while (r.pos < end) {
		r.align();
		if (end - r.pos < 2) break;
		const h = r.u16();
		const code = h >> 6;
		let len = h & 0x3f;
		if (len === 0x3f) len = r.u32();
		const start = r.pos;
		const tagEnd = Math.min(start + len, end);
		const tr = new Reader(r.b, start, tagEnd, ctx.version);
		try {
			if (code === 0) break;
			await readTag(code, tr, tagEnd, ctx, cur, frames, stream);
			if (code === 1) { frames.push(cur); cur = { ops: [] }; }
		} catch (e) {
			warn('error in tag ' + code + ': ' + e.message);
		}
		r.pos = start + len;
	}
	if (cur.ops.length || cur.actions || cur.label) frames.push(cur);
	while (frames.length < frameCount) frames.push({ ops: [] });

	if (stream.blocks.length && stream.head) {
		const total = stream.blocks.reduce((n, b) => n + b.length, 0);
		const data = new Uint8Array(total);
		let o = 0;
		for (const b of stream.blocks) { data.set(b, o); o += b.length; }
		const s = soundData(stream.head.format, stream.head.rate, stream.head.size, stream.head.stereo, data, warn);
		if (s) {
			const id = 'stream:' + timelineId;
			movie.characters[id] = { type: 'sound', mime: s.mime, data: s.data };
			const f = frames[stream.firstFrame] || frames[0];
			(f.sounds || (f.sounds = [])).push({ id, stream: true });
		}
	}
	return { frames };
}

const IGNORED_TAGS = new Set([24, 41, 63, 64, 65, 66, 69, 73, 74, 77, 78, 88, 255, 253]);

async function readTag(code, r, end, ctx, cur, frames, stream) {
	const { movie, warn, version } = ctx;
	const chars = movie.characters;
	switch (code) {
		case 1: return; // ShowFrame, handled by the caller
		case 9: movie.backgroundColor = r.rgb(); return;
		case 43: cur.label = r.string(); return;

		/* shapes */
		case 2: case 22: case 32: case 83: {
			const v = code === 2 ? 1 : code === 22 ? 2 : code === 32 ? 3 : 4;
			const id = r.u16();
			const bounds = r.rect();
			if (v === 4) { r.rect(); r.u8(); }
			const fills = readFillStyles(r, v), lines = readLineStyles(r, v);
			const recs = readShapeRecords(r, v, false);
			chars[id] = { type: 'shape', bounds, paths: buildShape(recs, fills, lines) };
			return;
		}
		case 46: case 84: {
			const v = code === 46 ? 1 : 2;
			const id = r.u16();
			const startBounds = r.rect(), endBounds = r.rect();
			if (v === 2) { r.rect(); r.rect(); r.u8(); }
			const offset = r.u32();
			const endStart = r.pos + offset;
			let n = r.u8();
			if (n === 0xff) n = r.u16();
			const fills = [];
			for (let i = 0; i < n; ++i) fills.push(readMorphFillStyle(r));
			const lines = readMorphLineStyles(r, v);
			const startRecords = readShapeRecords(r, 1, true);
			r.pos = endStart;
			const endEdges = readShapeRecords(r, 1, true).filter(e => !e.s);
			chars[id] = { type: 'morph', startBounds, endBounds, fills, lines, startRecords, endEdges };
			return;
		}

		/* bitmaps */
		case 8: ctx.jpegTables = r.rest(); return;
		case 6: {
			const id = r.u16();
			let data = r.rest();
			if (ctx.jpegTables && ctx.jpegTables.length > 4) {
				const joined = new Uint8Array(ctx.jpegTables.length + data.length);
				joined.set(ctx.jpegTables, 0); joined.set(data, ctx.jpegTables.length);
				data = joined;
			}
			chars[id] = jpegCharacter(data);
			return;
		}
		case 21: { const id = r.u16(); chars[id] = jpegCharacter(r.rest()); return; }
		case 35: case 90: {
			const id = r.u16();
			const alphaOffset = r.u32();
			if (code === 90) r.u16();
			const img = r.bytes(Math.min(alphaOffset, r.remaining()));
			const ch = jpegCharacter(img);
			const alphaData = r.rest();
			if (alphaData.length && ch.image.mime === 'image/jpeg') {
				try { ch.alpha = await inflate(alphaData); } catch (e) { warn('bad JPEG alpha data'); }
			}
			chars[id] = ch;
			return;
		}
		case 20: case 36: { const id = r.u16(); chars[id] = await decodeLossless(r, code === 36 ? 2 : 1, id); return; }

		/* sprites */
		case 39: {
			const id = r.u16();
			const count = r.u16();
			const tl = await readTimeline(r, end, ctx, count, id);
			chars[id] = { type: 'sprite', frameCount: count, frames: tl.frames };
			return;
		}

		/* display list */
		case 4: {
			const id = r.u16(), depth = r.u16();
			const op = { op: 'place', depth, id, move: false, matrix: r.matrix() };
			if (r.remaining() > 0) op.cxform = r.cxform(false);
			cur.ops.push(op);
			return;
		}
		case 26: case 70: {
			const f = r.u8();
			const f2 = code === 70 ? r.u8() : 0;
			const op = { op: 'place', depth: r.u16(), move: !!(f & 0x01) };
			if (code === 70 && ((f2 & 0x08) || ((f2 & 0x10) && (f & 0x02)))) op.className = r.string();
			if (f & 0x02) op.id = r.u16();
			if (f & 0x04) op.matrix = r.matrix();
			if (f & 0x08) op.cxform = r.cxform(true);
			if (f & 0x10) op.ratio = r.u16() / 65535;
			if (f & 0x20) op.name = r.string();
			if (f & 0x40) op.clipDepth = r.u16();
			if (code === 70) {
				if (f2 & 0x01) op.filters = readFilters(r, warn);
				if (f2 & 0x02) op.blend = BLEND[r.u8()] || 'normal';
				if (f2 & 0x04) r.u8(); // cacheAsBitmap
				if (f2 & 0x20) op.visible = !!r.u8();
				if (f2 & 0x40) r.rgba(); // opaque background
			}
			if (f & 0x80) op.clipActions = readClipActions(r, end, ctx.version);
			if (op.className && op.id === undefined) {
				const symId = movie.symbols[op.className];
				if (symId !== undefined) op.id = symId; else warn('PlaceObject3 by class name');
			}
			cur.ops.push(op);
			return;
		}
		case 5: { r.u16(); cur.ops.push({ op: 'remove', depth: r.u16() }); return; }
		case 28: cur.ops.push({ op: 'remove', depth: r.u16() }); return;

		/* fonts and text */
		case 10: { const id = r.u16(); chars[id] = readFont1(r, end, id); return; }
		case 48: case 75: { const id = r.u16(); chars[id] = readFont2(r, end, id, code === 75 ? 3 : 2); return; }
		case 13: case 62: {
			const id = r.u16();
			const f = chars[id];
			const nameLen = r.u8();
			const name = decodeString(r.bytes(nameLen), 6).replace(/\0+$/, '');
			const flags = r.u8();
			if (code === 62) r.u8();
			if (f && f.type === 'font') {
				f.name = f.name || name;
				f.italic = !!(flags & 0x04); f.bold = !!(flags & 0x02);
				const wide = !!(flags & 0x01);
				f.codes = [];
				for (let i = 0; i < f.glyphs.length && r.remaining() > 0; ++i) f.codes.push(wide ? r.u16() : r.u8());
			}
			return;
		}
		case 11: case 33: { const id = r.u16(); chars[id] = readText(r, code === 33 ? 2 : 1); return; }
		case 37: { const id = r.u16(); chars[id] = readEditText(r, version); return; }
		case 91: { const id = r.u16(); r.u8(); const name = r.string(); chars[id] = { type: 'font', name, glyphs: [], codes: [], emTwips: 1024, cff: true }; warn('DefineFont4 (CFF) fonts are drawn with a system font'); return; }

		/* buttons */
		case 7: case 34: {
			const id = r.u16();
			let trackAsMenu = false, actionOffset = 0;
			if (code === 34) { trackAsMenu = !!(r.u8() & 1); actionOffset = r.u16(); }
			const actionStart = r.pos - 2 + actionOffset;
			const records = [];
			for (;;) {
				const flags = r.u8();
				if (!flags) break;
				const rec = {
					states: { hit: !!(flags & 0x08), down: !!(flags & 0x04), over: !!(flags & 0x02), up: !!(flags & 0x01) },
					id: r.u16(), depth: r.u16(), matrix: r.matrix()
				};
				if (code === 34) {
					rec.cxform = r.cxform(true);
					if (flags & 0x10) rec.filters = readFilters(r, warn);
					if (flags & 0x20) rec.blend = BLEND[r.u8()] || 'normal';
				}
				records.push(rec);
			}
			const actions = [];
			if (code === 7) {
				actions.push({ cond: { release: true }, actions: parseActions(r, end, warn) });
			} else if (actionOffset) {
				r.pos = actionStart;
				for (;;) {
					const condStart = r.pos;
					const size = r.u16();
					const c1 = r.u8(), c2 = r.u8();
					const cond = {
						dragOver: !!(c1 & 0x80), releaseOutside: !!(c1 & 0x40), dragIn: !!(c1 & 0x20), dragOut: !!(c1 & 0x10),
						release: !!(c1 & 0x08), press: !!(c1 & 0x04), rollOut: !!(c1 & 0x02), rollOver: !!(c1 & 0x01),
						key: c2 >> 1, dragOutIdle: !!(c2 & 1)
					};
					const aEnd = size ? condStart + size : end;
					actions.push({ cond, actions: parseActions(r, aEnd, warn) });
					if (!size) break;
					r.pos = aEnd;
				}
			}
			chars[id] = { type: 'button', trackAsMenu, records, actions };
			return;
		}
		case 23: case 17: r.u16(); warn('button sound/cxform tags'); return;

		/* actions */
		case 12: { const a = parseActions(r, end, warn); if (a.length) cur.actions = (cur.actions || []).concat(a); return; }
		case 59: {
			const sprite = r.u16();
			(movie.initActions || (movie.initActions = [])).push({ id: sprite, actions: [['avm1', copyBytes(r.b, r.pos, end)]] });
			return;
		}
		case 72: case 82: movie.as3 = true; warn('ActionScript 3 code is not run; only the timeline plays'); return;

		/* symbols */
		case 56: case 76: {
			const n = r.u16();
			for (let i = 0; i < n; ++i) { const id = r.u16(); const name = r.string(); movie.symbols[name] = id; }
			return;
		}
		case 86: {
			const scenes = r.encU32();
			for (let i = 0; i < scenes; ++i) { r.encU32(); r.string(); }
			const labels = r.encU32();
			movie.sceneLabels = [];
			for (let i = 0; i < labels; ++i) movie.sceneLabels.push([r.encU32() + 1, r.string()]);
			return;
		}

		/* sound */
		case 14: {
			const id = r.u16();
			r.align();
			const format = r.ub(4), rate = r.ub(2), size = r.ub(1), stereo = r.ub(1);
			r.u32(); // sample count
			let data = r.rest();
			if (format === 2) data = data.subarray(2); // seek samples
			const s = soundData(format, rate, size, stereo, data, warn);
			if (s) chars[id] = { type: 'sound', mime: s.mime, data: s.data };
			return;
		}
		case 15: {
			const id = r.u16();
			const f = r.u8();
			const info = { id, stop: !!(f & 0x20), noMultiple: !!(f & 0x10) };
			if (f & 0x01) r.u32();
			if (f & 0x02) r.u32();
			if (f & 0x04) info.loops = r.u16();
			(cur.sounds || (cur.sounds = [])).push(info);
			return;
		}
		case 89: warn('StartSound2'); return;
		case 18: case 45: {
			r.u8();
			r.align();
			const format = r.ub(4), rate = r.ub(2), size = r.ub(1), stereo = r.ub(1);
			stream.head = { format, rate, size, stereo };
			return;
		}
		case 19: {
			if (!stream.head) return;
			if (!stream.blocks.length) stream.firstFrame = frames.length;
			let data = r.rest();
			if (stream.head.format === 2) data = data.subarray(4);
			stream.blocks.push(data);
			return;
		}
		case 60: case 61: warn('video'); return;
		case 87: warn('DefineBinaryData'); return;
		default:
			if (!IGNORED_TAGS.has(code)) warn('tag ' + code);
	}
}

/* ------------------------------------------------------------------ */
/* serialization                                                       */
/* ------------------------------------------------------------------ */

function toBase64(u8) {
	if (typeof Buffer !== 'undefined') return Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength).toString('base64');
	let s = '';
	for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
	return btoa(s);
}

function fromBase64(s) {
	if (typeof Buffer !== 'undefined' && typeof atob === 'undefined') return new Uint8Array(Buffer.from(s, 'base64'));
	const bin = atob(s);
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; ++i) out[i] = bin.charCodeAt(i);
	return out;
}

/** A plain Uint8Array copy (a Node Buffer would serialize as {type, data}). */
function copyBytes(bytes, start, end) { return new Uint8Array(bytes.subarray(start, end)); }

/** JSON.stringify with Uint8Arrays stored as {"$b64": "..."}. */
function serialize(movie, space) {
	return JSON.stringify(movie, function (k, v) {
		if (v instanceof Uint8Array) return { $b64: toBase64(v) };
		if (typeof v === 'number' && !Number.isInteger(v)) return +v.toPrecision(7);
		return v;
	}, space);
}

/** Restores Uint8Arrays in a movie that went through serialize() / JSON. */
function revive(obj) {
	if (Array.isArray(obj)) { for (let i = 0; i < obj.length; ++i) obj[i] = revive(obj[i]); return obj; }
	if (obj && typeof obj === 'object') {
		if (typeof obj.$b64 === 'string' && Object.keys(obj).length === 1) return fromBase64(obj.$b64);
		for (const k of Object.keys(obj)) obj[k] = revive(obj[k]);
	}
	return obj;
}

const movies = {};
/** Used by files written by tools/swf2flanvas.js. */
function register(name, data) { movies[name] = revive(data); return movies[name]; }

/** A short human-readable summary of a parsed movie. */
function summarize(movie) {
	const counts = {};
	for (const id in movie.characters) { const t = movie.characters[id].type; counts[t] = (counts[t] || 0) + 1; }
	return {
		swfVersion: movie.swfVersion, size: movie.width + 'x' + movie.height, frameRate: movie.frameRate,
		frames: movie.timeline.frames.length, characters: counts, as3: movie.as3, warnings: movie.warnings
	};
}

return { parse, buildShape, buildMorph, serialize, revive, register, movies, summarize, inflate, cleanJpeg, FORMAT, FORMAT_VERSION };
});
