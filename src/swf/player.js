/**
 * Flanvas SWF player: turns a movie from src/swf/parser.js into Flanvas
 * display objects (MovieClip, Shape, Bitmap, TextField, SimpleButton ...).
 *
 * Load order: src/flanvas.js, src/swf/parser.js, src/swf/avm1.js (optional: runs ActionScript 1/2),
 * src/swf/player.js.
 *
 *   flanvas.swf.play('movie.swf', document.getElementById('stage'));
 *
 *   // or, with more control
 *   flanvas.swf.load('movie.swf').then(movie => {
 *     var root = movie.createRoot();          // a MovieClip with the main timeline
 *     stage.addChild(root);
 *     var hero = movie.createSymbol('Hero');  // a library symbol by linkage name
 *   });
 *
 * Copyright (c) 2026 Jackson Rollins and contributors. MIT license (see flanvas.js).
 */
(function (global) {
'use strict';

const F = global.flanvas;
const P = global.FlanvasSWF;
if (!F || !P) throw new Error('Load src/flanvas.js and src/swf/parser.js before src/swf/player.js');

const { Shape, MovieClip, Bitmap, BitmapData, TextField, SimpleButton, Sprite, Matrix, ColorTransform, DisplayObject,
	DropShadowFilter, GlowFilter, BlurFilter, ColorMatrixFilter, Point } = F;
const { GraphicsItem, Bounds } = F._internal;

/* ------------------------------------------------------------------ */
/* conversion helpers                                                  */
/* ------------------------------------------------------------------ */

function toMatrix(a) { return a ? new Matrix(a[0], a[1], a[2], a[3], a[4], a[5]) : null; }
function toCT(a) { return a ? new ColorTransform(a[0], a[1], a[2], a[3], a[4], a[5], a[6], a[7]) : null; }
function rectBounds(r) { const b = new Bounds(); if (r) { b.add(r.x, r.y); b.add(r.x + r.width, r.y + r.height); } return b; }
function colorInt(c) { return (Math.round(c[0]) << 16) | (Math.round(c[1]) << 8) | Math.round(c[2]); }

function toFilters(list) {
	if (!list) return null;
	const out = [];
	for (const f of list) {
		const q = f.quality || 1;
		if (f.type === 'dropShadow') out.push(new DropShadowFilter(f.distance, f.angle, colorInt(f.color), f.color[3], f.blurX, f.blurY, f.strength, q, f.inner, f.knockout));
		else if (f.type === 'glow') out.push(new GlowFilter(colorInt(f.color), f.color[3], f.blurX, f.blurY, f.strength, q, f.inner, f.knockout));
		else if (f.type === 'blur') out.push(new BlurFilter(f.blurX, f.blurY, q));
		else if (f.type === 'colorMatrix') out.push(new ColorMatrixFilter(f.matrix));
	}
	return out;
}

function loadImage(bytes, mime) {
	return new Promise((resolve, reject) => {
		const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
		const img = new Image();
		img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
		img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Could not decode ' + mime + ' image')); };
		img.src = url;
	});
}

function makeCanvas(w, h) {
	const c = document.createElement('canvas');
	c.width = Math.max(1, w); c.height = Math.max(1, h);
	return c;
}

/* ------------------------------------------------------------------ */
/* display classes used only by converted content                      */
/* ------------------------------------------------------------------ */

/** A shape tween (DefineMorphShape). The timeline drives `ratio` from 0 to 1. */
class MorphShape extends Shape {
	constructor(movie, id) {
		super();
		this._movie = movie; this._id = id; this._ratio = -1;
		this.ratio = 0;
	}
	get ratio() { return this._ratio; }
	set ratio(t) {
		t = Math.max(0, Math.min(1, +t || 0));
		if (t === this._ratio) return;
		this._ratio = t;
		const g = this.graphics;
		g.clear();
		const m = this._movie.morphAt(this._id, t);
		g._addItems(m.items, m.bounds);
	}
}

/** Static text (DefineText): glyphs from an embedded font. */
class StaticText extends DisplayObject {
	constructor(movie, ch) {
		super();
		this._movie = movie;
		this._ch = ch;
		this._textMatrix = toMatrix(ch.matrix);
		this._bounds = rectBounds(ch.bounds);
	}
	get text() {
		let s = '';
		for (const rec of this._ch.records) {
			const font = this._movie.data.characters[rec.font];
			for (const g of rec.glyphs) s += font && font.codes[g[0]] !== undefined ? String.fromCharCode(font.codes[g[0]]) : '';
		}
		return s;
	}
	_getLocalBounds() { return this._bounds; }
	_renderSelf(ctx, ct) {
		const tm = this._textMatrix;
		ctx.save();
		ctx.transform(tm.a, tm.b, tm.c, tm.d, tm.tx, tm.ty);
		for (const rec of this._ch.records) {
			const font = this._movie.data.characters[rec.font];
			if (!font || !font.glyphs) continue;
			const paths = this._movie.glyphPaths(rec.font);
			const s = rec.height * 20 / font.emTwips;
			const c = rec.color;
			ctx.fillStyle = ct.css(c[0], c[1], c[2], c[3]);
			for (const g of rec.glyphs) {
				const p = paths[g[0]];
				if (!p) continue;
				ctx.save();
				ctx.translate(g[1], rec.y);
				ctx.scale(s, s);
				ctx.fill(p, 'evenodd');
				ctx.restore();
			}
		}
		ctx.restore();
	}
	_hitTestLocal(x, y) { return this._bounds.toRectangle().contains(x, y); }
	_addClip(path, m) {
		const b = this._bounds;
		const r = new Path2D(); r.rect(b.minX, b.minY, b.maxX - b.minX, b.maxY - b.minY);
		path.addPath(r, m.toDOMMatrix());
	}
}

/** DefineEditText: a TextField whose box starts at the tag's bounds. */
class SWFTextField extends TextField {
	constructor(ch) {
		super();
		this._ox = ch.bounds.x; this._oy = ch.bounds.y;
	}
	_getLocalBounds() { const b = super._getLocalBounds(); const o = new Bounds(); o.addRect(b, new Matrix(1, 0, 0, 1, this._ox, this._oy)); return o; }
	_renderSelf(ctx, ct, m, scale) { ctx.save(); ctx.translate(this._ox, this._oy); super._renderSelf(ctx, ct, m, scale); ctx.restore(); }
	_hitTestLocal(x, y) { return super._hitTestLocal(x - this._ox, y - this._oy); }
	_addClip(path, m) { super._addClip(path, new Matrix(1, 0, 0, 1, this._ox, this._oy).concat(m)); }
	_indexAt(x, y) { return super._indexAt(x - this._ox, y - this._oy); }
}

/* ------------------------------------------------------------------ */
/* AVM1 subset                                                         */
/* ------------------------------------------------------------------ */

function resolveTarget(clip, path) {
	if (!path) return clip;
	let o = clip;
	let parts = path.replace(/^_root\.?/, '/').replace(/\./g, '/').split('/');
	if (path[0] === '/' || /^_root/.test(path)) { while (o._parent && !(o._parent instanceof F.Stage)) o = o._parent; parts = parts.slice(1); }
	for (const p of parts) {
		if (!p || p === '.') continue;
		if (p === '..' || p === '_parent') o = o._parent || o;
		else if (o.getChildByName) o = o.getChildByName(p) || o;
	}
	return o;
}

/** getURL: only http(s) and mailto links, and only from user clicks, so content can't navigate the page on its own. */
function openURL(url, target, fromUser) {
	if (fromUser && /^(https?:|mailto:)/i.test(url)) window.open(url, target && target !== '_self' ? target : '_blank');
	else if (!fromUser) console.info('[flanvas.swf] ignored getURL from a frame script:', url);
}

/**
 * A JavaScript frame script (from Flanvas Studio documents). `this` is the timeline's clip;
 * `flanvas`, `stage`, `root` and `movie` are in scope, and so are the timeline's own stop, play,
 * gotoAndPlay, gotoAndStop, nextFrame and prevFrame, so `stop()` works as it did in Flash
 * (rather than calling the browser's window.stop). Only runs when the page opted in.
 */
const TIMELINE_FUNCTIONS = ['stop', 'play', 'gotoAndPlay', 'gotoAndStop', 'nextFrame', 'prevFrame'];
function runScript(movie, clip, code) {
	const cache = movie._scriptCache || (movie._scriptCache = new Map());
	let fn = cache.get(code);
	try {
		if (!fn) { fn = new Function('flanvas', 'stage', 'root', 'movie', ...TIMELINE_FUNCTIONS, code); cache.set(code, fn); }
		const own = TIMELINE_FUNCTIONS.map(k => typeof clip[k] === 'function' ? clip[k].bind(clip) : () => {});
		fn.call(clip, F, clip.stage || F.stage, movie._root || clip, movie, ...own);
	} catch (e) {
		console.error('[flanvas.swf] frame script error:', e);
	}
}

function runActions(movie, clip, actions, fromUser) {
	let target = clip;
	for (const a of actions) {
		try {
			switch (a[0]) {
				case 'stop': if (target.stop) target.stop(); break;
				case 'play': if (target.play) target.play(); break;
				case 'next': if (target.nextFrame) target.nextFrame(); break;
				case 'prev': if (target.prevFrame) target.prevFrame(); break;
				case 'goto':
					if (!target.gotoAndStop) break;
					if (typeof a[1] === 'string' && !target.currentLabels.some(l => l.name === a[1])) break;
					if (a[2]) target.gotoAndPlay(a[1]); else target.gotoAndStop(a[1]);
					break;
				case 'target': target = resolveTarget(clip, a[1]); break;
				case 'stopSounds': movie.stopAllSounds(); break;
				case 'js':
					if (movie.scripts) runScript(movie, clip, a[1]);
					else movie._warnOnce('This movie has JavaScript frame scripts; play it with {scripts: true} to run them');
					break;
				case 'avm1': {
					const avm = movie.avm;
					if (avm) avm.run(a[1], target, { fromUser });
					else movie._warnOnce('ActionScript 1/2 needs src/swf/avm1.js; this script was skipped');
					break;
				}
				case 'url':
					// Only follow links from user clicks, so converted content can't navigate the page on its own.
					openURL(a[1], a[2], fromUser);
					break;
			}
		} catch (e) {
			console.warn('[flanvas.swf]', e.message);
		}
	}
}

/* ------------------------------------------------------------------ */
/* the movie                                                           */
/* ------------------------------------------------------------------ */

class SWFMovie {
	constructor(data) {
		if (!data || data.format !== P.FORMAT) throw new Error('Not a Flanvas SWF movie');
		this.data = data;
		this.bitmaps = {};
		this.muted = false;
		this._timelines = {};
		this._shapes = {};
		this._morphs = {};
		this._glyphs = {};
		this._soundUrls = {};
		this._playing = {};
	}

	get width() { return this.data.width; }
	get height() { return this.data.height; }
	get frameRate() { return this.data.frameRate; }
	get swfVersion() { return this.data.swfVersion; }
	get backgroundColor() { const c = this.data.backgroundColor; return c ? colorInt(c) : null; }
	get warnings() { return this.data.warnings || []; }
	get symbols() { return Object.keys(this.data.symbols || {}); }

	/*
	 * Events between a movie and the page or app hosting it: a frame script calls
	 * movie.emit('finished', {score: 3}) and the host listens with movie.on('finished', fn)
	 * (or on('*', (name, data) => ...) for every event). See src/control.js.
	 */
	/**
	 * Events between the movie's scripts and its host. An event that nobody was listening for yet
	 * (one a frame 1 script sends before the host has attached, say) is kept and delivered to the
	 * first handler added for it, or for '*'.
	 */
	on(name, fn) {
		((this._handlers || (this._handlers = {}))[name] || (this._handlers[name] = [])).push(fn);
		const waiting = (this._unheard || []).filter(e => name === '*' || e.name === name);
		if (waiting.length) {
			this._unheard = this._unheard.filter(e => !waiting.includes(e));
			queueMicrotask(() => { for (const e of waiting) this._call(fn, name, e.name, e.data); });
		}
		return this;
	}
	off(name, fn) { const l = this._handlers && this._handlers[name]; if (l) { const i = l.indexOf(fn); if (i >= 0) l.splice(i, 1); } return this; }
	emit(name, data) {
		const h = this._handlers || {};
		const named = (h[name] || []).slice(), any = (h['*'] || []).slice();
		if (!named.length && !any.length) {
			(this._unheard || (this._unheard = [])).push({ name, data });
			if (this._unheard.length > 20) this._unheard.shift();
			return;
		}
		for (const fn of named) this._call(fn, name, name, data);
		for (const fn of any) this._call(fn, '*', name, data);
	}
	_call(fn, as, name, data) {
		try { if (as === '*') fn(name, data); else fn(data, name); } catch (e) { console.error('[flanvas.swf] "' + name + '" handler:', e); }
	}

	/** Decodes the movie's bitmaps. Must finish before display objects are created. */
	async prepare() {
		const jobs = [];
		for (const id in this.data.characters) {
			const ch = this.data.characters[id];
			if (ch.type === 'bitmap' && !this.bitmaps[id]) jobs.push(this._decodeBitmap(id, ch).catch(e => console.warn('[flanvas.swf] bitmap ' + id + ': ' + e.message)));
		}
		await Promise.all(jobs);
		return this;
	}

	async _decodeBitmap(id, ch) {
		let canvas;
		if (ch.rgba) {
			canvas = makeCanvas(ch.width, ch.height);
			const px = new Uint8ClampedArray(ch.rgba.buffer, ch.rgba.byteOffset, ch.width * ch.height * 4);
			canvas.getContext('2d').putImageData(new ImageData(px, ch.width, ch.height), 0, 0);
		} else if (ch.image) {
			const img = await loadImage(ch.image.data, ch.image.mime);
			canvas = makeCanvas(img.naturalWidth, img.naturalHeight);
			const ctx = canvas.getContext('2d', { willReadFrequently: !!ch.alpha });
			ctx.drawImage(img, 0, 0);
			if (ch.alpha && ch.alpha.length >= canvas.width * canvas.height) {
				const d = ctx.getImageData(0, 0, canvas.width, canvas.height);
				for (let i = 0, n = canvas.width * canvas.height; i < n; ++i) d.data[i * 4 + 3] = ch.alpha[i];
				ctx.putImageData(d, 0, 0);
			} else if (ch.alphaImage) {
				const mask = await loadImage(ch.alphaImage.data, ch.alphaImage.mime);
				ctx.globalCompositeOperation = 'destination-in';
				ctx.drawImage(mask, 0, 0);
				ctx.globalCompositeOperation = 'source-over';
			}
		} else return;
		this.bitmaps[id] = canvas;
	}

	/** The main timeline as a MovieClip. */
	createRoot() {
		const avm = this.avm;
		const root = new MovieClip(this._timeline('main'));
		root.name = 'root1';
		root._swfMovie = this;
		this._root = root;
		if (avm) {
			avm.setRoot(root);
			// #initclip blocks run before the first frame's scripts
			for (const init of this.data.initActions || []) for (const a of init.actions) if (a[0] === 'avm1') avm.run(a[1], root);
		}
		return root;
	}

	/** The ActionScript 1/2 interpreter, when src/swf/avm1.js is loaded and the movie isn't AS3. */
	get avm() {
		if (this._avm === undefined) {
			const lib = global.FlanvasAVM1;
			this._avm = lib && !this.data.as3 ? new lib.AVM1({
				movie: this, version: this.data.swfVersion, width: this.data.width, height: this.data.height,
				playSound: (id, loops) => this.playSounds([{ id, loops }]),
				stopSounds: () => this.stopAllSounds(),
				getURL: (url, target, fromUser) => openURL(url, target, fromUser)
			}) : null;
		}
		return this._avm;
	}

	_warnOnce(msg) {
		this._warned = this._warned || new Set();
		if (!this._warned.has(msg)) { this._warned.add(msg); console.warn('[flanvas.swf] ' + msg); }
	}

	/** Creates a library symbol by linkage/class name or character id. */
	createSymbol(nameOrId) {
		let id = nameOrId;
		if (typeof nameOrId === 'string' && this.data.symbols && nameOrId in this.data.symbols) id = this.data.symbols[nameOrId];
		const obj = this.instantiate(id);
		if (!obj) throw new Error('No displayable symbol ' + nameOrId);
		return obj;
	}

	instantiate(id) {
		const ch = this.data.characters[id];
		if (!ch) return null;
		switch (ch.type) {
			case 'shape': {
				const s = new Shape();
				const c = this._shape(id);
				s.graphics._addItems(c.items, c.bounds);
				return s;
			}
			case 'morph': return new MorphShape(this, id);
			case 'sprite': return new MovieClip(this._timeline(id));
			case 'bitmap': return this.bitmaps[id] ? new Bitmap(new BitmapData(this.bitmaps[id]), 'auto', true) : null;
			case 'text': return new StaticText(this, ch);
			case 'edittext': return this._textField(ch);
			case 'button': return this._button(ch);
		}
		return null;
	}

	_timeline(id) {
		if (this._timelines[id]) return this._timelines[id];
		const src = id === 'main' ? this.data.timeline.frames : this.data.characters[id].frames;
		const frames = src.map(f => ({
			label: f.label,
			actions: f.actions,
			sounds: f.sounds,
			ops: (f.ops || []).map(op => op.op === 'remove' ? op : Object.assign({}, op, {
				matrix: toMatrix(op.matrix) || undefined,
				cxform: toCT(op.cxform) || undefined,
				filters: toFilters(op.filters) || undefined
			}))
		}));
		if (id === 'main' && this.data.sceneLabels) {
			for (const [frame, name] of this.data.sceneLabels) if (frames[frame - 1] && !frames[frame - 1].label) frames[frame - 1].label = name;
		}
		const movie = this;
		const tl = {
			frames,
			resolve: (cid) => movie.instantiate(cid),
			runActions: (clip, actions) => { if (movie._avm) movie._avm.beforeFrame(clip); runActions(movie, clip, actions, false); },
			onPlace: (parent, inst, rec) => { if (movie._avm) movie._avm.onPlace(parent, inst, rec); },
			onRemove: (parent, inst) => { if (movie._avm) movie._avm.onRemove(parent, inst); },
			playSounds: (clip, sounds) => movie.playSounds(sounds)
		};
		this._timelines[id] = tl;
		return tl;
	}

	_style(s) {
		if (!s) return null;
		if (s.type === 'solid') return s;
		if (s.type === 'bitmap') {
			const src = this.bitmaps[s.id];
			if (!src) return null;
			return { type: 'bitmap', source: src, matrix: toMatrix(s.matrix), repeat: s.repeat, smooth: s.smooth };
		}
		return { type: s.type, stops: s.stops, matrix: toMatrix(s.matrix), spread: s.spread, interp: s.interp, focal: s.focal || 0 };
	}

	_items(paths) {
		const items = [];
		for (const p of paths) {
			let item;
			if (p.fill) {
				const f = this._style(p.fill);
				if (!f) continue;
				item = new GraphicsItem([], f, null);
			} else {
				const lf = this._style(p.line.fill);
				if (!lf) continue;
				item = new GraphicsItem([], null, Object.assign({}, p.line, { fill: lf }));
			}
			item.d = p.d;
			items.push(item);
		}
		return items;
	}

	_shape(id) {
		if (!this._shapes[id]) {
			const ch = this.data.characters[id];
			const bounds = rectBounds(ch.bounds);
			const items = this._items(ch.paths);
			for (const it of items) it._bounds = bounds;
			this._shapes[id] = { items, bounds };
		}
		return this._shapes[id];
	}

	morphAt(id, t) {
		const cache = this._morphs[id] || (this._morphs[id] = new Map());
		const k = Math.round(t * 65535);
		let m = cache.get(k);
		if (!m) {
			const ch = this.data.characters[id];
			const a = ch.startBounds, b = ch.endBounds;
			const bounds = rectBounds({
				x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t,
				width: a.width + (b.width - a.width) * t, height: a.height + (b.height - a.height) * t
			});
			const items = this._items(P.buildMorph(ch, t));
			for (const it of items) it._bounds = bounds;
			m = { items, bounds };
			if (cache.size > 512) cache.clear();
			cache.set(k, m);
		}
		return m;
	}

	glyphPaths(fontId) {
		if (!this._glyphs[fontId]) {
			const f = this.data.characters[fontId];
			this._glyphs[fontId] = (f && f.glyphs ? f.glyphs : []).map(d => d ? new Path2D(d) : null);
		}
		return this._glyphs[fontId];
	}

	_textField(ch) {
		const tf = new SWFTextField(ch);
		const font = ch.font !== null && ch.font !== undefined ? this.data.characters[ch.font] : null;
		const fmt = tf.defaultTextFormat;
		fmt.font = (font && font.name) || ch.fontClass || '_sans';
		fmt.size = ch.size;
		fmt.color = colorInt(ch.color);
		fmt.bold = !!(font && font.bold);
		fmt.italic = !!(font && font.italic);
		fmt.align = ch.align === 'justify' ? 'left' : ch.align;
		fmt.leftMargin = ch.leftMargin; fmt.rightMargin = ch.rightMargin; fmt.indent = ch.indent; fmt.leading = ch.leading;
		tf.defaultTextFormat = fmt;
		tf.width = ch.bounds.width; tf.height = ch.bounds.height;
		tf.wordWrap = ch.wordWrap;
		tf.multiline = ch.multiline;
		tf.displayAsPassword = ch.password;
		tf.type = ch.readOnly ? 'dynamic' : 'input';
		tf.selectable = !ch.noSelect;
		tf.border = tf.background = ch.border;
		if (ch.maxChars) tf.maxChars = ch.maxChars;
		if (ch.html) tf.htmlText = ch.text; else tf.text = ch.text;
		if (ch.autoSize) tf.autoSize = 'left';
		tf.variable = ch.variableName || null;
		return tf;
	}

	_button(ch) {
		const make = (state) => {
			const s = new Sprite();
			const recs = ch.records.filter(r => r.states[state]).sort((a, b) => a.depth - b.depth);
			for (const r of recs) {
				const o = this.instantiate(r.id);
				if (!o) continue;
				o._setMatrix(toMatrix(r.matrix));
				if (r.cxform) o._colorTransform = toCT(r.cxform);
				const f = toFilters(r.filters);
				if (f) o.filters = f;
				if (r.blend) o.blendMode = r.blend;
				s.addChild(o);
			}
			return s;
		};
		const btn = new SimpleButton(make('up'), make('over'), make('down'), make('hit'));
		btn.trackAsMenu = ch.trackAsMenu;
		const movie = this;
		const on = (cond, type) => {
			const list = ch.actions.filter(a => a.cond[cond]);
			if (!list.length) return;
			btn.addEventListener(type, () => {
				let clip = btn._parent;
				while (clip && !(clip instanceof MovieClip)) clip = clip._parent;
				if (!clip) return;
				for (const a of list) runActions(movie, clip, a.actions, true);
				F._internal.drainActions();
			});
		};
		on('release', 'click');
		on('press', 'mouseDown');
		on('rollOver', 'rollOver');
		on('rollOut', 'rollOut');
		on('releaseOutside', 'releaseOutside');
		return btn;
	}

	/* --- sound --- */

	_soundUrl(id) {
		if (!this._soundUrls[id]) {
			const ch = this.data.characters[id];
			if (!ch || ch.type !== 'sound') return null;
			this._soundUrls[id] = URL.createObjectURL(new Blob([ch.data], { type: ch.mime }));
		}
		return this._soundUrls[id];
	}

	playSounds(list) {
		if (this.muted) return;
		for (const s of list) {
			const playing = this._playing[s.id] || (this._playing[s.id] = []);
			if (s.stop) { for (const a of playing) a.pause(); playing.length = 0; continue; }
			if ((s.noMultiple || s.stream) && playing.some(a => !a.paused && !a.ended)) continue;
			const url = this._soundUrl(s.id);
			if (!url) continue;
			const audio = new Audio(url);
			let loops = s.loops || 0;
			audio.addEventListener('ended', () => {
				if (loops-- > 0) { audio.currentTime = 0; audio.play().catch(() => {}); }
				else { const i = playing.indexOf(audio); if (i >= 0) playing.splice(i, 1); }
			});
			playing.push(audio);
			audio.play().catch(() => { /* browsers block audio until the user interacts with the page */ });
		}
	}

	stopAllSounds() {
		for (const id in this._playing) { for (const a of this._playing[id]) a.pause(); this._playing[id] = []; }
	}

	dispose() {
		this.stopAllSounds();
		if (this._avm) this._avm.dispose();
		for (const id in this._soundUrls) URL.revokeObjectURL(this._soundUrls[id]);
		this._soundUrls = {};
	}
}

/* ------------------------------------------------------------------ */
/* public API                                                          */
/* ------------------------------------------------------------------ */

async function fromData(data) {
	if (typeof data === 'string') data = P.revive(JSON.parse(data));
	const movie = new SWFMovie(data);
	await movie.prepare();
	return movie;
}

async function fromBytes(bytes) { return fromData(await P.parse(bytes)); }

async function load(url) {
	const res = await fetch(url);
	if (!res.ok) throw new Error('Could not load ' + url + ': ' + res.status + ' ' + res.statusText);
	return fromBytes(await res.arrayBuffer());
}

/**
 * Plays a movie on a canvas using the global stage.
 * @param source a .swf URL, a name registered by a converted .js file, SWF bytes, movie data or an SWFMovie
 * @param canvas the canvas to draw on (optional if stage.canvas is already set)
 * @return Promise<{movie, root}>
 */
async function play(source, canvas, options = {}) {
	let movie;
	if (source instanceof SWFMovie) movie = source;
	else if (typeof source === 'string') movie = P.movies[source] ? await fromData(P.movies[source]) : await load(source);
	else if (source instanceof ArrayBuffer || ArrayBuffer.isView(source)) movie = await fromBytes(source);
	else movie = await fromData(source);

	const stage = options.stage || F.stage;
	if (canvas && stage.canvas !== canvas) {
		canvas.setAttribute('width', movie.width);
		canvas.setAttribute('height', movie.height);
		if (options.fit !== false) { canvas.style.width = movie.width + 'px'; canvas.style.height = movie.height + 'px'; }
		stage.canvas = canvas;
	} else if (stage.canvas) {
		stage.stageWidth = movie.width; stage.stageHeight = movie.height;
	}
	if (options.scripts) movie.scripts = true;
	stage.frameRate = movie.frameRate;
	if (movie.backgroundColor !== null) stage.color = movie.backgroundColor;
	if (options.replace !== false) stage.removeChildren();
	const root = movie.createRoot();
	root.x = -movie.data.x; root.y = -movie.data.y;
	stage.addChild(root);
	F._internal.drainActions(); // frame 1 scripts run as the movie loads
	if (movie.warnings.length && options.quiet !== true) console.info('[flanvas.swf] not converted:', movie.warnings.join('; '));
	return { movie, root };
}

F.swf = { load, fromBytes, fromData, play, SWFMovie, MorphShape, StaticText, SWFTextField, parse: P.parse };

})(typeof window !== 'undefined' ? window : globalThis);
