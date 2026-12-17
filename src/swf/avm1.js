/**
 * An ActionScript 1/2 (AVM1) interpreter for Flanvas SWF movies.
 *
 * Runs the bytecode the parser keeps as ['avm1', bytes]: frame scripts, button and clip
 * event handlers (on(), onClipEvent()), #initclip blocks and AS2 classes. Display objects
 * are the Flanvas ones; their AS2 variables live in a per-object `_as2` object whose
 * prototype is MovieClip.prototype (or TextField.prototype, Button.prototype), so user code
 * that extends those prototypes or registers classes works.
 *
 * Covered: all SWF 4-8 actions except loadMovie/loadVariables and XML/networking classes.
 * Built-in classes: Object, Array, String, Number, Boolean, Function, Math, Date, Error,
 * MovieClip, TextField, Button, Color, Key, Mouse, Stage, AsBroadcaster, TextFormat, Sound
 * (event sounds), System, flash.geom and flash.filters.
 */
(function (root, factory) {
	if (typeof module === 'object' && module.exports) module.exports = factory();
	else root.FlanvasAVM1 = factory();
})(typeof window !== 'undefined' ? window : globalThis, function () {
'use strict';

const DEF = Symbol('avm1.function');
const NEW = Symbol('avm1.construct');
const ACT = Symbol('avm1.activation');
const IFACES = Symbol('avm1.interfaces');
const TARGET = Symbol('avm1.target');
const STEP_LIMIT = 5e6;
const MAX_DEPTH = 255;
const DEPTH_OFFSET = 16384; // AS2 depth 0 is timeline depth 16384

const PROPS = ['_x', '_y', '_xscale', '_yscale', '_currentframe', '_totalframes', '_alpha', '_visible', '_width', '_height',
	'_rotation', '_target', '_framesloaded', '_name', '_droptarget', '_url', '_highquality', '_focusrect', '_soundbuftime',
	'_quality', '_xmouse', '_ymouse'];
const BUTTON_HANDLERS = ['onPress', 'onRelease', 'onReleaseOutside', 'onRollOver', 'onRollOut', 'onDragOver', 'onDragOut'];
const BUTTON_EVENTS = ['press', 'release', 'releaseOutside', 'rollOver', 'rollOut', 'dragOver', 'dragOut'];

class AS2Throw { constructor(value) { this.value = value; } }

/*
 * Host objects that scripts must never reach. AS2 values sit on prototype chains that end in
 * the page's own Object.prototype and Function.prototype, so `f.constructor` or
 * `o.__proto__.__proto__` would otherwise hand a movie the page's Function constructor (and with
 * it arbitrary JavaScript) or let it change every object on the page. Every value that flows from
 * a property read or a native call back into a script goes through safe().
 */
const FORBIDDEN = new Set([Function, Function.prototype, Object, Object.prototype, Array, Array.prototype,
	String, String.prototype, Number, Number.prototype, Boolean, Boolean.prototype, Date, Date.prototype,
	RegExp, RegExp.prototype, Error, Error.prototype, Symbol, Promise, Proxy, Reflect, JSON, globalThis,
	typeof eval === 'function' ? eval : null, Object.getPrototypeOf(async function () {}).constructor,
	Object.getPrototypeOf(function* () {}).constructor, Object.getPrototypeOf(async function* () {}).constructor,
	Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]()))].filter(Boolean));
function safe(v) { return v !== null && (typeof v === 'object' || typeof v === 'function') && FORBIDDEN.has(v) ? undefined : v; }
class SuperObject { constructor(thisObj, home) { this.thisObj = thisObj; this.home = home; } }

function hidden(obj, name, value) {
	Object.defineProperty(obj, name, { value, writable: true, configurable: true, enumerable: false });
	return value;
}

const latin1 = typeof TextDecoder !== 'undefined' ? new TextDecoder('latin1') : null;
const utf8 = typeof TextDecoder !== 'undefined' ? new TextDecoder('utf-8') : null;

class AVM1 {
	/**
	 * @param host {movie, version, root?, stage?, runFrameActions(clip, frameIndex), playSound(id, loops), stopSounds(), getURL(url, target)}
	 */
	constructor(host) {
		this.host = host;
		this.version = host.version || 8;
		this.root = null;
		this.steps = 0;
		this.depth = 0;
		this.fromUser = false;
		this.registers = [undefined, undefined, undefined, undefined];
		this.tracked = new Set();      // display objects with AS2 state or clip events
		this.textVars = new Set();     // text fields bound to variables
		this.classes = new Map();      // character id -> constructor (Object.registerClass)
		this.timers = new Map();
		this.keys = new Set();
		this.lastKey = 0; this.lastAscii = 0;
		this.strings = new WeakMap();
		this.warned = new Set();
		this.onTrace = null;
		this.start = Date.now();
		this._setupGlobals();
	}

	warn(msg) {
		if (this.warned.has(msg)) return;
		this.warned.add(msg);
		console.warn('[flanvas.swf] ' + msg);
	}

	/* ------------------------------------------------------------------ */
	/* entry points                                                        */
	/* ------------------------------------------------------------------ */

	/** Runs a block of bytecode in a timeline. */
	run(bytes, clip, opts) {
		if (!bytes || !clip) return;
		const outer = this.fromUser;
		if (opts && opts.fromUser) this.fromUser = true;
		const c = this._ctx(bytes, clip, clip, [this.global, clip], this.registers, []);
		this._guard(() => this.exec(c, 0, bytes.length));
		this.fromUser = outer;
	}

	/** Calls an AS2 function value from outside (events, timers). */
	callback(fn, thisObj, args, fromUser) {
		if (typeof fn !== 'function') return undefined;
		const outer = this.fromUser;
		if (fromUser) this.fromUser = true;
		let r;
		this._guard(() => { r = this.callValue(fn, thisObj, args || []); });
		this.fromUser = outer;
		return r;
	}

	_guard(fn) {
		const top = this.depth === 0;
		if (top) this.steps = 0;
		try {
			fn();
		} catch (e) {
			if (!top) throw e;
			if (e instanceof AS2Throw) console.warn('[flanvas.swf] uncaught ActionScript exception:', this.toStr(e.value));
			else console.warn('[flanvas.swf] ActionScript error:', e && e.message, e && e.stack);
		}
		if (top) this.syncTextVariables();
	}

	_ctx(code, target, base, scope, registers, pool) {
		return {
			code, view: new DataView(code.buffer, code.byteOffset, code.byteLength),
			stack: [], scope, target, base, thisObj: target, registers, pool, home: undefined, version: this.version,
			targetIdx: scope.length - 1
		};
	}

	/* ------------------------------------------------------------------ */
	/* the interpreter loop                                                */
	/* ------------------------------------------------------------------ */

	exec(c, pc, end) {
		const code = c.code, v = c.view, st = c.stack;
		const pop = () => st.length ? st.pop() : undefined;
		const push = (x) => { st.push(x); };
		const bool = (b) => c.version >= 5 ? !!b : (b ? 1 : 0);
		while (pc < end) {
			if (++this.steps > STEP_LIMIT) throw new Error('A script ran for too long and was stopped');
			const op = code[pc++];
			if (op === 0) return undefined;
			let len = 0;
			if (op >= 0x80) { len = v.getUint16(pc, true); pc += 2; }
			const next = pc + len;
			switch (op) {
				/* --- SWF 3 --- */
				case 0x04: { const t = this.clipTarget(c); if (t && t.nextFrame) t.nextFrame(); break; }
				case 0x05: { const t = this.clipTarget(c); if (t && t.prevFrame) t.prevFrame(); break; }
				case 0x06: { const t = this.clipTarget(c); if (t && t.play) t.play(); break; }
				case 0x07: { const t = this.clipTarget(c); if (t && t.stop) t.stop(); break; }
				case 0x08: break; // toggle quality
				case 0x09: if (this.host.stopSounds) this.host.stopSounds(); break;
				case 0x81: { const t = this.clipTarget(c); if (t && t.gotoAndStop) this.gotoFrame(t, v.getUint16(pc, true) + 1, false); break; }
				case 0x83: { const s1 = this.readString(c, pc); const s2 = this.readString(c, s1.next); this.getURL(s1.s, s2.s); break; }
				case 0x8a: break; // WaitForFrame: everything is loaded
				case 0x8b: this.setTarget(c, this.readString(c, pc).s); break;
				case 0x8c: { const t = this.clipTarget(c); if (t && t.gotoAndStop) this.gotoFrame(t, this.readString(c, pc).s, false); break; }

				/* --- SWF 4: stack and arithmetic --- */
				case 0x96: this.push(c, pc, next); break;
				case 0x17: pop(); break;
				case 0x0a: { const b = this.toNum(pop()), a = this.toNum(pop()); push(a + b); break; }
				case 0x0b: { const b = this.toNum(pop()), a = this.toNum(pop()); push(a - b); break; }
				case 0x0c: { const b = this.toNum(pop()), a = this.toNum(pop()); push(a * b); break; }
				case 0x0d: {
					const b = this.toNum(pop()), a = this.toNum(pop());
					push(b === 0 && c.version < 5 ? '#ERROR#' : a / b);
					break;
				}
				case 0x0e: { const b = this.toNum(pop()), a = this.toNum(pop()); push(bool(a === b)); break; }
				case 0x0f: { const b = this.toNum(pop()), a = this.toNum(pop()); push(bool(a < b)); break; }
				case 0x10: { const b = this.toBool(pop()), a = this.toBool(pop()); push(bool(a && b)); break; }
				case 0x11: { const b = this.toBool(pop()), a = this.toBool(pop()); push(bool(a || b)); break; }
				case 0x12: push(bool(!this.toBool(pop()))); break;
				case 0x13: { const b = this.toStr(pop()), a = this.toStr(pop()); push(bool(a === b)); break; }
				case 0x14: case 0x31: push(this.toStr(pop()).length); break;
				case 0x15: case 0x35: {
					const count = this.toInt(pop()), index = this.toInt(pop()), s = this.toStr(pop());
					const start = Math.max(0, index - 1);
					push(count < 0 ? s.slice(start) : s.substr(start, count));
					break;
				}
				case 0x18: push(this.toInt(pop())); break;
				case 0x1c: push(this.getVariable(c, this.toStr(pop()))); break;
				case 0x1d: { const val = pop(); this.setVariable(c, this.toStr(pop()), val); break; }
				case 0x20: this.setTarget(c, pop()); break;
				case 0x21: { const b = this.toStr(pop()), a = this.toStr(pop()); push(a + b); break; }
				case 0x22: {
					const idx = this.toInt(pop()), tgt = pop();
					const clip = this.targetOf(c, tgt);
					push(clip && PROPS[idx] ? this.getMember(clip, PROPS[idx]) : undefined);
					break;
				}
				case 0x23: {
					const val = pop(), idx = this.toInt(pop()), tgt = pop();
					const clip = this.targetOf(c, tgt);
					if (clip && PROPS[idx]) this.setMember(clip, PROPS[idx], val);
					break;
				}
				case 0x24: {
					const depth = this.toInt(pop()), name = this.toStr(pop()), src = this.targetOf(c, pop());
					if (src) this.duplicate(src, name, depth - DEPTH_OFFSET);
					break;
				}
				case 0x25: { const t = this.targetOf(c, pop()); if (t) this.removeClip(t); break; }
				case 0x26: this.trace(pop()); break;
				case 0x27: {
					const t = this.targetOf(c, pop());
					const lock = this.toBool(pop());
					let rect = null;
					if (this.toBool(pop())) {
						const y2 = this.toNum(pop()), x2 = this.toNum(pop()), y1 = this.toNum(pop()), x1 = this.toNum(pop());
						rect = [x1, y1, x2, y2];
					}
					if (t) this.startDrag(t, lock, rect);
					break;
				}
				case 0x28: this.stopDrag(); break;
				case 0x29: { const b = this.toStr(pop()), a = this.toStr(pop()); push(bool(a < b)); break; }
				case 0x30: { const max = this.toInt(pop()); push(max > 0 ? Math.floor(Math.random() * max) : 0); break; }
				case 0x32: case 0x36: { const s = this.toStr(pop()); push(s.length ? s.charCodeAt(0) : 0); break; }
				case 0x33: case 0x37: push(String.fromCharCode(this.toInt(pop()))); break;
				case 0x34: push(Date.now() - this.start); break;
				case 0x99: pc = next + v.getInt16(pc, true); continue;
				case 0x9d: { const off = v.getInt16(pc, true); if (this.toBool(pop())) { pc = next + off; continue; } break; }
				case 0x9e: this.callFrame(c, pop()); break;
				case 0x9a: {
					const flags = code[pc];
					const target = this.toStr(pop()), url = this.toStr(pop());
					if (flags & 0x03 || flags & 0x40 || flags & 0x80) {
						if (flags & 0x80) this.warn('loadVariables is not supported');
						else if (flags & 0x40) this.warn('loadMovie is not supported');
						else this.getURL(url, target);
					} else this.getURL(url, target);
					break;
				}
				case 0x9f: {
					const flags = code[pc];
					const bias = flags & 2 ? v.getUint16(pc + 1, true) : 0;
					this.gotoFrame2(c, pop(), !!(flags & 1), bias);
					break;
				}
				case 0x8d: pop(); break; // WaitForFrame2

				/* --- SWF 5 --- */
				case 0x88: {
					const n = v.getUint16(pc, true);
					let p = pc + 2;
					const pool = [];
					for (let i = 0; i < n; ++i) { const r = this.readString(c, p); pool.push(r.s); p = r.next; }
					c.pool = pool;
					break;
				}
				case 0x87: c.registers[code[pc]] = st[st.length - 1]; break;
				case 0x4c: push(st[st.length - 1]); break;
				case 0x4d: { const b = pop(), a = pop(); push(b); push(a); break; }
				case 0x3a: {
					const name = this.toStr(pop()), obj = pop();
					push(this.deleteMember(obj, name));
					break;
				}
				case 0x3b: {
					const name = this.toStr(pop());
					const s = this.findScope(c, name);
					push(s ? this.deleteMember(s, name) : false);
					break;
				}
				case 0x3c: { const val = pop(); this.defineLocal(c, this.toStr(pop()), val, true); break; }
				case 0x41: this.defineLocal(c, this.toStr(pop()), undefined, false); break;
				case 0x3d: {
					const name = this.toStr(pop());
					const args = this.popArgs(c);
					push(this.callFunctionByName(c, name, args));
					break;
				}
				case 0x52: {
					const name = pop(), obj = pop();
					const args = this.popArgs(c);
					push(this.callMethod(c, obj, name, args));
					break;
				}
				case 0x40: {
					const name = this.toStr(pop());
					const args = this.popArgs(c);
					push(this.construct(this.getVariable(c, name), args));
					break;
				}
				case 0x53: {
					const name = pop(), obj = pop();
					const args = this.popArgs(c);
					const ctor = name === undefined || name === '' ? obj : this.getMember(obj, this.toStr(name));
					push(this.construct(ctor, args));
					break;
				}
				case 0x3e: return { r: pop() };
				case 0x3f: { const b = this.toNum(pop()), a = this.toNum(pop()); push(a % b); break; }
				case 0x42: {
					const n = this.toInt(pop());
					const arr = this.newArray();
					for (let i = 0; i < n; ++i) arr.push(pop());
					push(arr);
					break;
				}
				case 0x43: {
					const n = this.toInt(pop());
					const pairs = [];
					for (let i = 0; i < n; ++i) { const val = pop(); pairs.push([this.toStr(pop()), val]); }
					const obj = this.newObject();
					for (let i = pairs.length - 1; i >= 0; --i) obj[pairs[i][0]] = pairs[i][1];
					push(obj);
					break;
				}
				case 0x44: push(this.typeOf(pop())); break;
				case 0x45: { const o = pop(); push(this.isDisplay(o) ? this.dotPath(o) : undefined); break; }
				case 0x46: { const o = this.getVariable(c, this.toStr(pop())); this.enumerate(c, o); break; }
				case 0x55: this.enumerate(c, pop()); break;
				case 0x47: {
					const b = this.toPrimitive(pop()), a = this.toPrimitive(pop());
					push(typeof a === 'string' || typeof b === 'string' ? this.toStr(a) + this.toStr(b) : this.toNum(a) + this.toNum(b));
					break;
				}
				case 0x48: { const b = pop(), a = pop(); push(this.compare(a, b)); break; }
				case 0x67: { const b = pop(), a = pop(); push(this.compare(b, a)); break; }
				case 0x49: { const b = pop(), a = pop(); push(this.looseEquals(a, b)); break; }
				case 0x66: { const b = pop(), a = pop(); push(this.strictEquals(a, b)); break; }
				case 0x68: { const b = this.toStr(pop()), a = this.toStr(pop()); push(a > b); break; }
				case 0x4a: push(this.toNum(pop())); break;
				case 0x4b: push(this.toStr(pop())); break;
				case 0x4e: { const name = pop(), obj = pop(); push(this.getMember(obj, name)); break; }
				case 0x4f: { const val = pop(), name = pop(), obj = pop(); this.setMember(obj, name, val); break; }
				case 0x50: push(this.toNum(pop()) + 1); break;
				case 0x51: push(this.toNum(pop()) - 1); break;
				case 0x60: { const b = this.toInt32(pop()), a = this.toInt32(pop()); push(a & b); break; }
				case 0x61: { const b = this.toInt32(pop()), a = this.toInt32(pop()); push(a | b); break; }
				case 0x62: { const b = this.toInt32(pop()), a = this.toInt32(pop()); push(a ^ b); break; }
				case 0x63: { const b = this.toInt32(pop()), a = this.toInt32(pop()); push(a << (b & 31)); break; }
				case 0x64: { const b = this.toInt32(pop()), a = this.toInt32(pop()); push(a >> (b & 31)); break; }
				case 0x65: { const b = this.toInt32(pop()), a = this.toInt32(pop()); push(a >>> (b & 31)); break; }
				case 0x94: {
					const size = v.getUint16(pc, true);
					let obj = pop();
					const bodyEnd = next + size;
					if (typeof obj === 'string' || typeof obj === 'number' || typeof obj === 'boolean') obj = this.box(obj);
					if (obj !== null && obj !== undefined && (typeof obj === 'object' || typeof obj === 'function')) {
						c.scope.push(obj);
						let r;
						try { r = this.exec(c, next, bodyEnd); } finally { c.scope.pop(); }
						if (r) return r;
					}
					pc = bodyEnd;
					continue;
				}
				case 0x9b: case 0x8e: {
					const fn = this.defineFunction(c, pc, next, op === 0x8e);
					pc = fn.end;
					if (fn.name) this.defineLocal(c, fn.name, fn.fn, true);
					else push(fn.fn);
					continue;
				}

				/* --- SWF 6/7 --- */
				case 0x54: { const ctor = pop(), obj = pop(); push(this.instanceOf(obj, ctor)); break; }
				case 0x69: {
					const sup = pop(), sub = pop();
					if (typeof sub === 'function' && sup !== null && sup !== undefined) {
						const proto = Object.create(this.isObject(sup.prototype) ? sup.prototype : this.ObjectProto);
						hidden(proto, '__constructor__', sup);
						hidden(proto, 'constructor', sub);
						sub.prototype = proto;
					}
					break;
				}
				case 0x2b: { const obj = pop(), ctor = pop(); push(this.instanceOf(obj, ctor) ? obj : null); break; }
				case 0x2c: {
					const ctor = pop(), n = this.toInt(pop());
					const list = [];
					for (let i = 0; i < n; ++i) list.push(pop());
					if (typeof ctor === 'function' && this.isObject(ctor.prototype)) hidden(ctor.prototype, IFACES, list);
					break;
				}
				case 0x2a: throw new AS2Throw(pop());
				case 0x8f: {
					const flags = code[pc];
					const trySize = v.getUint16(pc + 1, true), catchSize = v.getUint16(pc + 3, true), finSize = v.getUint16(pc + 5, true);
					let catchName = null, catchReg = -1;
					if (flags & 4) catchReg = code[pc + 7]; else catchName = this.readString(c, pc + 7).s;
					const tryStart = next, catchStart = tryStart + trySize, finStart = catchStart + catchSize, after = finStart + finSize;
					const r = this.tryBlock(c, flags, tryStart, catchStart, finStart, after, catchName, catchReg);
					if (r) return r;
					pc = after;
					continue;
				}
				default:
					this.warn('Unsupported ActionScript instruction 0x' + op.toString(16));
			}
			pc = next;
		}
		return undefined;
	}

	tryBlock(c, flags, tryStart, catchStart, finStart, after, catchName, catchReg) {
		const depth = c.scope.length, stackDepth = c.stack.length;
		let result, pending = null;
		try {
			result = this.exec(c, tryStart, catchStart);
		} catch (e) {
			c.scope.length = depth;
			if ((flags & 1) && e instanceof AS2Throw) {
				c.stack.length = stackDepth;
				if (catchReg >= 0) c.registers[catchReg] = e.value;
				else this.defineLocal(c, catchName, e.value, true);
				try { result = this.exec(c, catchStart, finStart); } catch (e2) { pending = e2; }
			} else pending = e;
		}
		if (flags & 2) {
			const fr = this.exec(c, finStart, after);
			if (fr) { result = fr; pending = null; }
		}
		if (pending) throw pending;
		return result;
	}

	readString(c, p) {
		const code = c.code;
		let cache = this.strings.get(code);
		if (!cache) { cache = new Map(); this.strings.set(code, cache); }
		const hit = cache.get(p);
		if (hit) return hit;
		let e = p;
		while (e < code.length && code[e] !== 0) e++;
		const bytes = code.subarray(p, e);
		let s;
		if (c.version >= 6 && utf8) s = utf8.decode(bytes);
		else if (latin1) s = latin1.decode(bytes);
		else s = String.fromCharCode.apply(null, bytes);
		const r = { s, next: e + 1 };
		cache.set(p, r);
		return r;
	}

	push(c, pc, end) {
		const code = c.code, v = c.view;
		while (pc < end) {
			const t = code[pc++];
			switch (t) {
				case 0: { const r = this.readString(c, pc); c.stack.push(r.s); pc = r.next; break; }
				case 1: c.stack.push(v.getFloat32(pc, true)); pc += 4; break;
				case 2: c.stack.push(null); break;
				case 3: c.stack.push(undefined); break;
				case 4: c.stack.push(c.registers[code[pc++]]); break;
				case 5: c.stack.push(!!code[pc++]); break;
				case 6: { // high and low 32 bit words are swapped
					const b = new DataView(new ArrayBuffer(8));
					b.setUint32(0, v.getUint32(pc + 4, true), true);
					b.setUint32(4, v.getUint32(pc, true), true);
					c.stack.push(b.getFloat64(0, true));
					pc += 8;
					break;
				}
				case 7: c.stack.push(v.getInt32(pc, true)); pc += 4; break;
				case 8: c.stack.push(c.pool[code[pc++]]); break;
				case 9: c.stack.push(c.pool[v.getUint16(pc, true)]); pc += 2; break;
				default: return;
			}
		}
	}

	popArgs(c) {
		const n = this.toInt(c.stack.length ? c.stack.pop() : undefined);
		const args = [];
		for (let i = 0; i < n; ++i) args.push(c.stack.length ? c.stack.pop() : undefined);
		return args;
	}

	/* ------------------------------------------------------------------ */
	/* functions                                                           */
	/* ------------------------------------------------------------------ */

	defineFunction(c, pc, next, v2) {
		const code = c.code, v = c.view;
		let r = this.readString(c, pc);
		const name = r.s;
		let p = r.next;
		const nParams = v.getUint16(p, true); p += 2;
		const def = { name, params: [], v2: null, scope: c.scope.slice(), pool: c.pool, base: c.base, code, version: c.version };
		if (v2) {
			const regCount = code[p++];
			const f1 = code[p++], f2 = code[p++];
			def.v2 = { regCount, f1, f2 };
			for (let i = 0; i < nParams; ++i) {
				const reg = code[p++];
				r = this.readString(c, p); p = r.next;
				def.params.push({ name: r.s, reg });
			}
		} else {
			for (let i = 0; i < nParams; ++i) { r = this.readString(c, p); p = r.next; def.params.push({ name: r.s, reg: 0 }); }
		}
		const size = v.getUint16(p, true); p += 2;
		def.start = next;
		def.end = next + size;
		return { name, fn: this.makeFunction(def), end: def.end };
	}

	makeFunction(def) {
		const avm = this;
		const fn = function (...args) { return avm.callAS(fn, this, args, undefined); };
		hidden(fn, DEF, def);
		Object.setPrototypeOf(fn, this.FunctionProto);
		const proto = Object.create(this.ObjectProto);
		hidden(proto, 'constructor', fn);
		fn.prototype = proto;
		return fn;
	}

	callAS(fn, thisObj, args, home) {
		const def = fn[DEF];
		if (++this.depth > MAX_DEPTH) {
			this.depth--;
			throw new Error('256 levels of recursion were exceeded in one action list');
		}
		try {
			const act = Object.create(null);
			act[ACT] = true;
			const argArray = this.newArray(args);
			hidden(argArray, 'callee', fn);
			hidden(argArray, 'caller', this.callerFn === undefined ? null : this.callerFn);
			const base = def.base || (this.isDisplay(thisObj) ? thisObj : this.root);
			const c = {
				code: def.code, view: new DataView(def.code.buffer, def.code.byteOffset, def.code.byteLength),
				stack: [], scope: def.scope.concat([act]), target: base, base, thisObj, registers: null, pool: def.pool,
				home, version: def.version
			};
			if (def.v2) {
				const regs = c.registers = new Array(Math.max(4, def.v2.regCount)).fill(undefined);
				const { f1, f2 } = def.v2;
				let r = 1;
				if (f1 & 0x01) regs[r++] = thisObj;
				if (f1 & 0x04) regs[r++] = argArray; else if (!(f1 & 0x08)) act.arguments = argArray;
				if (f1 & 0x10) regs[r++] = this.makeSuper(c); else if (!(f1 & 0x20)) act.super = this.makeSuper(c);
				if (f1 & 0x40) regs[r++] = this.root;
				if (f1 & 0x80) regs[r++] = this.parentOf(base);
				if (f2 & 0x01) regs[r++] = this.global;
				def.params.forEach((p, i) => { if (p.reg) regs[p.reg] = args[i]; else act[p.name] = args[i]; });
			} else {
				c.registers = [undefined, undefined, undefined, undefined];
				act.arguments = argArray;
				def.params.forEach((p, i) => { act[p.name] = args[i]; });
			}
			const outerCaller = this.callerFn;
			this.callerFn = fn;
			try {
				const res = this.exec(c, def.start, def.end);
				return res ? res.r : undefined;
			} finally { this.callerFn = outerCaller; }
		} finally {
			this.depth--;
		}
	}

	makeSuper(c) {
		let home = c.home;
		if (!home) {
			const o = this.isDisplay(c.thisObj) ? this.varsOf(c.thisObj) : c.thisObj;
			home = this.isObject(o) ? Object.getPrototypeOf(o) : null;
		}
		return new SuperObject(c.thisObj, home);
	}

	callValue(fn, thisObj, args, home) {
		if (typeof fn !== 'function') return undefined;
		if (fn[DEF]) return this.callAS(fn, thisObj, args, home);
		try {
			if (FORBIDDEN.has(fn)) return undefined;
			return safe(Reflect.apply(fn, thisObj, args));
		} catch (e) {
			if (e instanceof AS2Throw) throw e;
			if (e && /too long|recursion/.test(e.message)) throw e;
			this.warn('Error in built-in function ' + (fn.name || '') + ': ' + (e && e.message));
			return undefined;
		}
	}

	callFunctionByName(c, name, args) {
		if (name === 'super') {
			const sup = this.makeSuper(c);
			const home = sup.home;
			const ctor = home && home.__constructor__;
			if (typeof ctor !== 'function') return undefined;
			return this.callValue(ctor, c.thisObj, args, ctor.prototype);
		}
		let fn, thisObj;
		if (/[.:/]/.test(name)) {
			fn = this.getVariable(c, name);
		} else {
			const s = this.findScope(c, name);
			if (s) {
				fn = this.getMember(s, name);
				thisObj = s[ACT] || s === this.global ? undefined : s;
			} else fn = this.getSpecialVariable(c, name);
		}
		if (thisObj === undefined) thisObj = c.version >= 6 ? undefined : c.target;
		return this.callValue(fn, thisObj, args, undefined);
	}

	callMethod(c, obj, name, args) {
		if (name === undefined || name === null || name === '') {
			if (obj instanceof SuperObject) {
				const ctor = obj.home && obj.home.__constructor__;
				return this.callValue(ctor, obj.thisObj, args, ctor && ctor.prototype);
			}
			return this.callValue(obj, undefined, args, undefined);
		}
		name = this.toStr(name);
		if (obj instanceof SuperObject) {
			const proto = obj.home ? Object.getPrototypeOf(obj.home) : null;
			if (!proto) return undefined;
			const fn = proto[name];
			return this.callValue(fn, obj.thisObj, args, this.ownerOf(proto, name));
		}
		if (obj === null || obj === undefined) return undefined;
		const fn = this.getMember(obj, name);
		if (typeof fn !== 'function') return undefined;
		const holder = this.isDisplay(obj) ? this.varsOf(obj) : (this.isObject(obj) ? obj : null);
		return this.callValue(fn, obj, args, holder ? this.ownerOf(holder, name) : undefined);
	}

	ownerOf(obj, name) {
		for (let o = obj; o; o = Object.getPrototypeOf(o)) if (Object.prototype.hasOwnProperty.call(o, name)) return o;
		return undefined;
	}

	construct(ctor, args) {
		if (typeof ctor !== 'function') return undefined;
		if (ctor[NEW]) return ctor[NEW](args);
		if (ctor[DEF]) {
			const proto = this.isObject(ctor.prototype) ? ctor.prototype : this.ObjectProto;
			const obj = Object.create(proto);
			hidden(obj, '__constructor__', ctor);
			if (this.version < 7) hidden(obj, 'constructor', ctor);
			const r = this.callAS(ctor, obj, args, proto);
			return this.isObject(r) && r !== obj && typeof r !== 'function' ? obj : obj;
		}
		if (FORBIDDEN.has(ctor)) return undefined;
		try { return safe(Reflect.construct(ctor, args)); } catch (e) { return undefined; }
	}

	/* ------------------------------------------------------------------ */
	/* variables and scope                                                 */
	/* ------------------------------------------------------------------ */

	findScope(c, name) {
		for (let i = c.scope.length - 1; i >= 0; --i) {
			const s = c.scope[i];
			if (this.has(s, name)) return s;
		}
		return null;
	}

	getSpecialVariable(c, name) {
		switch (name) {
			case 'this': return c.thisObj;
			case '_global': return this.global;
			case '_root': return this.root;
			case '_level0': return this.root;
			case '_parent': return this.parentOf(c.target);
			case 'super': return this.makeSuper(c);
		}
		if (this.version < 7) {
			const l = name.toLowerCase();
			if (l !== name) return this.getSpecialVariable(c, l);
		}
		return undefined;
	}

	getVariable(c, name) {
		if (name === 'this') return c.thisObj;
		if (/[:/.]/.test(name) && name !== '.' ) return this.getPath(c, name);
		const s = this.findScope(c, name);
		if (s) return this.getMember(s, name);
		return this.getSpecialVariable(c, name);
	}

	setVariable(c, name, value) {
		if (name === 'this') { c.thisObj = value; return; }
		if (/[:/.]/.test(name)) {
			const p = this.splitPath(name);
			if (p) {
				const obj = p.path === '' ? c.target : this.resolvePath(c, p.path);
				if (obj !== undefined && obj !== null) this.setMember(obj, p.name, value);
				return;
			}
		}
		for (let i = c.scope.length - 1; i >= 1; --i) {
			const s = c.scope[i];
			if (this.has(s, name)) { this.setMember(s, name, value); return; }
		}
		const base = c.target || c.base;
		if (base) this.setMember(base, name, value);
	}

	defineLocal(c, name, value, assign) {
		if (/[:/.]/.test(name) && assign) { this.setVariable(c, name, value); return; }
		const top = c.scope[c.scope.length - 1];
		if (top && top[ACT]) {
			if (assign || !(name in top)) top[name] = value;
			return;
		}
		const base = c.target || c.base;
		if (!base) return;
		if (assign || !this.has(base, name)) this.setMember(base, name, value);
	}

	/** Splits "path:var" or "a.b.c" into a target path and a member name. */
	splitPath(name) {
		let i = name.lastIndexOf(':');
		if (i >= 0) return { path: name.slice(0, i), name: name.slice(i + 1) };
		i = name.lastIndexOf('.');
		if (i > 0) return { path: name.slice(0, i), name: name.slice(i + 1) };
		return null;
	}

	getPath(c, name) {
		if (name.indexOf(':') >= 0) {
			const p = this.splitPath(name);
			const obj = p.path === '' ? c.target : this.resolvePath(c, p.path);
			return obj === undefined || obj === null ? undefined : this.getMember(obj, p.name);
		}
		return this.resolvePath(c, name);
	}

	/** Resolves "/a/b", "../a", "_root.a.b", "a.b", "this.a" etc. */
	resolvePath(c, path) {
		if (this.isDisplay(path)) return path;
		path = this.toStr(path);
		if (path === '') return c.target;
		const isRef = (v) => this.isObject(v) || this.isDisplay(v);
		if (path.indexOf('/') >= 0) {
			let obj = path[0] === '/' ? this.root : (c.target || c.base);
			for (const seg of path.split('/')) {
				if (seg === '') continue;
				obj = seg === '..' ? this.parentOf(obj) : this.getMember(obj, seg);
				if (!isRef(obj)) return undefined;
			}
			return obj;
		}
		const segs = path.split('.');
		const walk = (obj, from) => {
			for (let k = from; k < segs.length; ++k) {
				if (!isRef(obj)) return { fail: true };
				const seg = segs[k];
				obj = seg === '_parent' && this.isDisplay(obj) ? this.parentOf(obj) : this.getMember(obj, seg);
			}
			return { value: obj };
		};
		const first = segs[0];
		switch (first) {
			case 'this': return walk(c.thisObj, 1).value;
			case '_global': return walk(this.global, 1).value;
			case '_root': case '_level0': return walk(this.root, 1).value;
			case '_parent': return walk(this.parentOf(c.target), 1).value;
		}
		// Flash tries the path from each scope in turn, innermost first, until one resolves
		for (let i = c.scope.length - 1; i >= 0; --i) {
			const sc = c.scope[i];
			if (!this.has(sc, first)) continue;
			const r = walk(this.getMember(sc, first), 1);
			if (!r.fail) return r.value;
		}
		const special = this.getSpecialVariable(c, first);
		return special === undefined ? undefined : walk(special, 1).value;
	}

	/** A target given as a path string or a clip ("" means the current target). */
	targetOf(c, t) {
		if (this.isDisplay(t)) return t;
		if (t === undefined || t === null || t === '') return c.target;
		const r = this.resolvePath(c, this.toStr(t));
		return this.isDisplay(r) ? r : undefined;
	}

	clipTarget(c) { return c.target; }

	setTarget(c, t) {
		let target;
		if (t === '' || t === undefined || t === null) target = c.base;
		else if (this.isDisplay(t)) target = t;
		else {
			const base = { target: c.base, base: c.base, thisObj: c.base, scope: c.scope, version: c.version };
			target = this.resolvePath(base, this.toStr(t));
			if (!this.isDisplay(target)) target = undefined;
		}
		// the target replaces the timeline in the scope chain; an invalid target leaves _root there
		c.target = target;
		const entry = target || this.root;
		if (c.targetIdx === undefined) {
			// in a function: put a target scope just below the activation
			c.targetIdx = c.scope.length - 1;
			c.scope.splice(c.targetIdx, 0, entry);
		} else c.scope[c.targetIdx] = entry;
	}

	has(obj, name) {
		if (obj === null || obj === undefined) return false;
		if (this.isDisplay(obj)) return this.clipHas(obj, name);
		if (typeof obj !== 'object' && typeof obj !== 'function') return false;
		if (name in obj) return true;
		if (this.version < 7) return this.ciKey(obj, name) !== undefined;
		return false;
	}

	ciKey(obj, name) {
		const l = name.toLowerCase();
		for (const k in obj) if (k.toLowerCase() === l) return k;
		return undefined;
	}

	/* ------------------------------------------------------------------ */
	/* members                                                             */
	/* ------------------------------------------------------------------ */

	getMember(obj, name) {
		if (obj === null || obj === undefined) return undefined;
		name = typeof name === 'string' ? name : this.toStr(name);
		if (this.isDisplay(obj)) return this.clipGet(obj, name);
		if (obj instanceof SuperObject) {
			const proto = obj.home ? Object.getPrototypeOf(obj.home) : null;
			return proto ? safe(proto[name]) : undefined;
		}
		switch (typeof obj) {
			case 'string':
				if (name === 'length') return obj.length;
				return safe(this.StringProto[name]);
			case 'number': return safe(this.NumberProto[name]);
			case 'boolean': return safe(this.BooleanProto[name]);
			case 'object': case 'function': {
				if (FORBIDDEN.has(obj)) return undefined;
				if (name in obj) return safe(obj[name]);
				if (this.version < 7) { const k = this.ciKey(obj, name); if (k !== undefined) return safe(obj[k]); }
				const res = obj.__resolve;
				if (typeof res === 'function' && name !== '__resolve') return this.callValue(res, obj, [name]);
				return undefined;
			}
		}
		return undefined;
	}

	setMember(obj, name, value) {
		if (obj === null || obj === undefined) return;
		name = typeof name === 'string' ? name : this.toStr(name);
		if (this.isDisplay(obj)) { this.clipSet(obj, name, value); return; }
		if (obj instanceof SuperObject) return;
		if (typeof obj !== 'object' && typeof obj !== 'function') return;
		if (FORBIDDEN.has(obj)) return;
		if (name === '__proto__') { if (this.isObject(value) && !FORBIDDEN.has(value)) { try { Object.setPrototypeOf(obj, value); } catch (e) { /* cycle */ } } return; }
		if (this.version < 7 && !(name in obj)) { const k = this.ciKey(obj, name); if (k !== undefined) name = k; }
		try { obj[name] = value; } catch (e) { /* read-only */ }
	}

	deleteMember(obj, name) {
		if (this.isDisplay(obj)) obj = this.varsOf(obj);
		if (!this.isObject(obj) && typeof obj !== 'function') return false;
		if (!Object.prototype.hasOwnProperty.call(obj, name)) {
			if (this.version >= 7) return false;
			const k = this.ciKey(obj, name);
			if (k === undefined || !Object.prototype.hasOwnProperty.call(obj, k)) return false;
			name = k;
		}
		try { return delete obj[name]; } catch (e) { return false; }
	}

	enumerate(c, obj) {
		c.stack.push(undefined);
		if (obj === null || obj === undefined) return;
		const keys = [];
		if (this.isDisplay(obj)) {
			if (obj._children) for (const ch of obj._children) if (ch._name) keys.push(ch._name);
			for (const k in this.varsOf(obj)) keys.push(k);
		} else if (typeof obj === 'object' || typeof obj === 'function') {
			for (const k in obj) keys.push(k);
		}
		for (let i = keys.length - 1; i >= 0; --i) c.stack.push(keys[i]);
	}

	/* --- display objects --- */

	isDisplay(o) {
		const F = globalThis.flanvas;
		return !!o && typeof o === 'object' && !!F && o instanceof F.DisplayObject;
	}
	isObject(o) { return o !== null && (typeof o === 'object' || typeof o === 'function'); }

	varsOf(obj) {
		let v = obj._as2;
		if (!v) {
			v = obj._as2 = Object.create(this.protoFor(obj));
			this.track(obj);
		}
		return v;
	}

	protoFor(obj) {
		const F = globalThis.flanvas;
		if (obj instanceof F.TextField) return this.TextFieldProto;
		if (obj instanceof F.SimpleButton) return this.ButtonProto;
		return this.MovieClipProto;
	}

	track(obj) { this.tracked.add(obj); }

	parentOf(obj) {
		const F = globalThis.flanvas;
		if (!obj || obj === this.root) return undefined;
		const p = obj._parent;
		if (!p || p instanceof F.Stage) return undefined;
		return p;
	}

	childByName(obj, name) {
		if (!obj._children) return undefined;
		for (const ch of obj._children) if (ch._name === name) return ch;
		if (this.version < 7) {
			const l = name.toLowerCase();
			for (const ch of obj._children) if (ch._name && ch._name.toLowerCase() === l) return ch;
		}
		return undefined;
	}

	clipHas(obj, name) {
		if (name[0] === '_' && this.clipProp(obj, name.toLowerCase(), true)) return true;
		const v = this.varsOf(obj);
		if (name in v) return true;
		if (this.version < 7 && this.ciKey(v, name) !== undefined) return true;
		if (this.childByName(obj, name)) return true;
		return this.nativeClipProp(obj, name, true);
	}

	clipGet(obj, name) {
		if (name[0] === '_') {
			const l = name.toLowerCase();
			if (this.clipProp(obj, l, true)) return this.clipProp(obj, l, false);
		}
		const v = this.varsOf(obj);
		if (name in v) return safe(v[name]);
		if (this.version < 7) { const k = this.ciKey(v, name); if (k !== undefined) return safe(v[k]); }
		const child = this.childByName(obj, name);
		if (child) return child;
		if (this.nativeClipProp(obj, name, true)) return this.nativeClipProp(obj, name, false);
		return undefined;
	}

	/** _x, _y, ... With `test` set, says whether the name is a clip property. */
	clipProp(o, l, test) {
		const F = globalThis.flanvas;
		const mc = o instanceof F.MovieClip;
		switch (l) {
			case '_x': return test || o.x;
			case '_y': return test || o.y;
			case '_xscale': return test || o.scaleX * 100;
			case '_yscale': return test || o.scaleY * 100;
			case '_rotation': return test || o.rotation;
			case '_alpha': return test || o.alpha * 100;
			case '_visible': return test || o.visible;
			case '_width': return test || o.width;
			case '_height': return test || o.height;
			case '_name': return test || o.name;
			case '_target': return test || this.slashPath(o);
			case '_currentframe': return test || (mc ? o.currentFrame : 1);
			case '_totalframes': return test || (mc ? o.totalFrames : 1);
			case '_framesloaded': return test || (mc ? o.totalFrames : 1);
			case '_parent': return test || this.parentOf(o);
			case '_root': case '_level0': return test || this.root;
			case '_xmouse': return test || o.mouseX;
			case '_ymouse': return test || o.mouseY;
			case '_droptarget': return test || '';
			case '_url': return test || (this.host.url || '');
			case '_highquality': return test || 1;
			case '_quality': return test || 'HIGH';
			case '_focusrect': return test || true;
			case '_soundbuftime': return test || 5;
			case '_lockroot': return test || false;
		}
		return test ? false : undefined;
	}

	setClipProp(o, l, value) {
		const n = () => this.toNum(value);
		const ok = (x) => !isNaN(x) && isFinite(x);
		switch (l) {
			case '_x': if (ok(n())) o.x = Math.round(n() * 20) / 20; return true;
			case '_y': if (ok(n())) o.y = Math.round(n() * 20) / 20; return true;
			case '_xscale': if (ok(n())) o.scaleX = n() / 100; return true;
			case '_yscale': if (ok(n())) o.scaleY = n() / 100; return true;
			case '_rotation': if (ok(n())) o.rotation = n(); return true;
			case '_alpha': if (ok(n())) o.alpha = n() / 100; return true;
			case '_visible': o.visible = this.toBool(value); return true;
			case '_width': if (ok(n()) && n() >= 0) o.width = n(); return true;
			case '_height': if (ok(n()) && n() >= 0) o.height = n(); return true;
			case '_name': o.name = this.toStr(value); return true;
			case '_highquality': case '_quality': case '_focusrect': case '_soundbuftime': case '_lockroot': return true;
			case '_target': case '_currentframe': case '_totalframes': case '_framesloaded': case '_parent': case '_root':
			case '_xmouse': case '_ymouse': case '_droptarget': case '_url': case '_level0': return true;
		}
		return false;
	}

	/** Non-underscore properties backed by the Flanvas object (enabled, text, ...). */
	nativeClipProp(o, name, test, set, value) {
		const F = globalThis.flanvas;
		const avm = this;
		const tf = o instanceof F.TextField;
		const color = (v) => this.toInt(v) & 0xffffff;
		const props = {
			enabled: [() => o.enabled !== false, (v) => { o.enabled = avm.toBool(v); }],
			useHandCursor: [() => o.useHandCursor !== false, (v) => { o.useHandCursor = avm.toBool(v); }],
			blendMode: [() => o.blendMode, (v) => { o.blendMode = typeof v === 'number' ? ['normal', 'normal', 'layer', 'multiply', 'screen', 'lighten', 'darken', 'difference', 'add', 'subtract', 'invert', 'alpha', 'erase', 'overlay', 'hardlight'][v] || 'normal' : avm.toStr(v); }],
			filters: [() => avm.newArray(o.filters || []), (v) => { o.filters = Array.isArray(v) ? Array.from(v) : []; }],
			cacheAsBitmap: [() => !!o.cacheAsBitmap, (v) => { o.cacheAsBitmap = avm.toBool(v); }],
			opaqueBackground: [() => o.opaqueBackground === null ? undefined : o.opaqueBackground, (v) => { o.opaqueBackground = v === undefined || v === null ? null : color(v); }],
			hitArea: [() => o.hitArea || undefined, (v) => { o.hitArea = avm.isDisplay(v) ? v : null; }],
			trackAsMenu: [() => !!o.trackAsMenu, (v) => { o.trackAsMenu = avm.toBool(v); }],
			focusEnabled: [() => !!o._as2focusEnabled, (v) => { o._as2focusEnabled = avm.toBool(v); }],
			tabEnabled: [() => o.tabEnabled, (v) => { o.tabEnabled = avm.toBool(v); }],
			tabIndex: [() => o.tabIndex, (v) => { o.tabIndex = v; }]
		};
		if (tf) Object.assign(props, {
			text: [() => { avm.syncText(o); return o.text; }, (v) => { o.text = avm.toStr(v); avm.pushText(o); }],
			htmlText: [() => { avm.syncText(o); return o.htmlText; }, (v) => { o.htmlText = avm.toStr(v); avm.pushText(o); }],
			html: [() => !!o._as2html, (v) => { o._as2html = avm.toBool(v); }],
			textColor: [() => o.textColor, (v) => { o.textColor = color(v); }],
			border: [() => o.border, (v) => { o.border = avm.toBool(v); }],
			borderColor: [() => o.borderColor, (v) => { o.borderColor = color(v); }],
			background: [() => o.background, (v) => { o.background = avm.toBool(v); }],
			backgroundColor: [() => o.backgroundColor, (v) => { o.backgroundColor = color(v); }],
			autoSize: [() => o.autoSize === 'none' ? 'none' : o.autoSize, (v) => { o.autoSize = v === true ? 'left' : v === false || v === undefined || v === null ? 'none' : avm.toStr(v); }],
			wordWrap: [() => o.wordWrap, (v) => { o.wordWrap = avm.toBool(v); }],
			multiline: [() => o.multiline, (v) => { o.multiline = avm.toBool(v); }],
			selectable: [() => o.selectable, (v) => { o.selectable = avm.toBool(v); }],
			type: [() => o.type, (v) => { o.type = avm.toStr(v) === 'input' ? 'input' : 'dynamic'; }],
			variable: [() => o.variable === null ? null : o.variable, (v) => { o.variable = v === null || v === undefined ? null : avm.toStr(v); avm.bindText(o); }],
			maxChars: [() => o.maxChars || null, (v) => { o.maxChars = avm.toInt(v); }],
			password: [() => o.displayAsPassword, (v) => { o.displayAsPassword = avm.toBool(v); }],
			length: [() => o.length !== undefined ? o.length : o.text.length, null],
			textWidth: [() => o.textWidth, null],
			textHeight: [() => o.textHeight, null],
			embedFonts: [() => !!o.embedFonts, (v) => { o.embedFonts = avm.toBool(v); }],
			restrict: [() => o.restrict === undefined ? null : o.restrict, (v) => { o.restrict = v; }],
			condenseWhite: [() => !!o.condenseWhite, (v) => { o.condenseWhite = avm.toBool(v); }],
			scroll: [() => o.scrollV || 1, (v) => { o.scrollV = avm.toInt(v); }],
			maxscroll: [() => o.maxScrollV || 1, null],
			hscroll: [() => 0, () => {}],
			maxhscroll: [() => 0, null],
			bottomScroll: [() => o.bottomScrollV || 1, null]
		});
		const p = props[name];
		if (test) return !!p;
		if (!p) return set ? false : undefined;
		if (set) { if (p[1]) p[1](value); return true; }
		return p[0]();
	}

	clipSet(obj, name, value) {
		if (name[0] === '_' && this.setClipProp(obj, name.toLowerCase(), value)) return;
		if (this.nativeClipProp(obj, name, true)) { this.nativeClipProp(obj, name, false, true, value); return; }
		const v = this.varsOf(obj);
		if (name === '__proto__') { if (this.isObject(value) && !FORBIDDEN.has(value)) { try { Object.setPrototypeOf(v, value); } catch (e) { /* cycle */ } } return; }
		if (this.version < 7 && !(name in v)) { const k = this.ciKey(v, name); if (k !== undefined) name = k; }
		try { v[name] = value; } catch (e) { /* read-only */ }
		if (BUTTON_HANDLERS.indexOf(name) >= 0 && typeof value === 'function' && 'buttonMode' in obj && !(obj instanceof globalThis.flanvas.SimpleButton)) {
			obj.buttonMode = true;
		}
	}

	/* ------------------------------------------------------------------ */
	/* conversions                                                         */
	/* ------------------------------------------------------------------ */

	/** ECMA ToPrimitive: valueOf first, or toString first with the 'string' hint (and for dates). */
	toPrimitive(v, hint) {
		if (v === null || v === undefined || typeof v !== 'object' && typeof v !== 'function') return v;
		if (this.isDisplay(v)) return hint === 'string' ? this.dotPath(v) : v;
		if (v instanceof SuperObject) return undefined;
		const order = hint === 'string' || (!hint && v instanceof Date) ? ['toString', 'valueOf'] : ['valueOf', 'toString'];
		for (const name of order) {
			const f = this.getMember(v, name);
			if (typeof f === 'function') {
				const p = this.callValue(f, v, []);
				if (!this.isObject(p)) return p;
			}
		}
		return undefined;
	}

	toNum(v) {
		switch (typeof v) {
			case 'number': return v;
			case 'boolean': return v ? 1 : 0;
			case 'undefined': return this.version >= 7 ? NaN : 0;
			case 'string': return this.strToNum(v);
		}
		if (v === null) return this.version >= 7 ? NaN : 0;
		if (this.isDisplay(v)) return NaN;
		const p = this.toPrimitive(v, 'number');
		return this.isObject(p) ? NaN : this.toNum(p === undefined ? NaN : p);
	}

	strToNum(s) {
		if (s === '') return NaN;
		if (/^\s*0x[0-9a-f]+\s*$/i.test(s) && this.version >= 6) return parseInt(s, 16);
		if (/^\s*$/.test(s)) return NaN;
		if (/^\s*[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?\s*$/i.test(s)) return Number(s);
		if (/^\s*[+-]?Infinity\s*$/.test(s)) return NaN;
		return NaN;
	}

	toInt(v) { const n = this.toNum(v); return isNaN(n) || !isFinite(n) ? 0 : Math.trunc(n); }
	toInt32(v) { const n = this.toNum(v); return isNaN(n) || !isFinite(n) ? 0 : n | 0; }

	toBool(v) {
		switch (typeof v) {
			case 'boolean': return v;
			case 'number': return !isNaN(v) && v !== 0;
			case 'string': return this.version >= 7 ? v.length > 0 : (() => { const n = this.strToNum(v); return !isNaN(n) && n !== 0; })();
			case 'undefined': return false;
		}
		return v !== null;
	}

	numToStr(n) {
		if (isNaN(n)) return 'NaN';
		if (n === Infinity) return 'Infinity';
		if (n === -Infinity) return '-Infinity';
		if (n === 0) return '0';
		const neg = n < 0;
		const e = Math.abs(n).toExponential(14); // d.dddddddddddddde+x (15 significant digits)
		let [mant, exp] = e.split('e');
		let x = parseInt(exp, 10);
		let digits = mant.replace('.', '').replace(/0+$/, '');
		if (digits === '') digits = '0';
		let s;
		if (x < -5 || x >= 15) {
			s = digits[0] + (digits.length > 1 ? '.' + digits.slice(1) : '') + 'e' + (x >= 0 ? '+' : '') + x;
		} else if (x < 0) {
			s = '0.' + '0'.repeat(-x - 1) + digits;
		} else if (digits.length <= x + 1) {
			s = digits + '0'.repeat(x + 1 - digits.length);
		} else {
			s = digits.slice(0, x + 1) + '.' + digits.slice(x + 1);
		}
		return neg ? '-' + s : s;
	}

	toStr(v) {
		switch (typeof v) {
			case 'string': return v;
			case 'number': return this.numToStr(v);
			case 'boolean': return v ? 'true' : 'false';
			case 'undefined': return this.version >= 7 ? 'undefined' : '';
		}
		if (v === null) return 'null';
		if (this.isDisplay(v)) return this.dotPath(v);
		if (v instanceof SuperObject) return '[object Object]';
		const p = this.toPrimitive(v, 'string');
		if (p === undefined) return typeof v === 'function' ? '[type Function]' : '[type Object]';
		return this.toStr(p);
	}

	typeOf(v) {
		if (v === null) return 'null';
		if (this.isDisplay(v)) return v instanceof globalThis.flanvas.TextField || v instanceof globalThis.flanvas.SimpleButton ? 'object' : 'movieclip';
		switch (typeof v) {
			case 'function': return 'function';
			case 'object': return 'object';
		}
		return typeof v;
	}

	compare(a, b) {
		a = this.toPrimitive(a); b = this.toPrimitive(b);
		if (typeof a === 'string' && typeof b === 'string') return a < b;
		const x = this.toNum(a), y = this.toNum(b);
		if (isNaN(x) || isNaN(y)) return undefined;
		return x < y;
	}

	looseEquals(a, b) {
		const ta = this.kind(a), tb = this.kind(b);
		if (ta === tb) {
			if (ta === 'number') return a === b;
			return a === b;
		}
		if ((a === undefined || a === null) && (b === undefined || b === null)) return true;
		if (a === undefined || a === null || b === undefined || b === null) return false;
		if (ta === 'boolean') return this.looseEquals(a ? 1 : 0, b);
		if (tb === 'boolean') return this.looseEquals(a, b ? 1 : 0);
		if (ta === 'number' && tb === 'string') return a === this.toNum(b);
		if (ta === 'string' && tb === 'number') return this.toNum(a) === b;
		if (ta === 'object' && tb !== 'object') { const p = this.toPrimitive(a); return this.isObject(p) ? false : this.looseEquals(p, b); }
		if (tb === 'object' && ta !== 'object') { const p = this.toPrimitive(b); return this.isObject(p) ? false : this.looseEquals(a, p); }
		return false;
	}

	kind(v) {
		if (v === null) return 'null';
		const t = typeof v;
		return t === 'function' ? 'object' : t;
	}

	strictEquals(a, b) { return a === b; }

	instanceOf(obj, ctor) {
		if (typeof ctor !== 'function' || !this.isObject(obj) && !this.isDisplay(obj)) return false;
		const proto = ctor.prototype;
		if (!this.isObject(proto)) return false;
		let o = this.isDisplay(obj) ? this.varsOf(obj) : obj;
		for (o = Object.getPrototypeOf(o); o; o = Object.getPrototypeOf(o)) {
			if (o === proto) return true;
			const ifs = o[IFACES];
			if (ifs && this.implementsIface(ifs, ctor)) return true;
		}
		if (ctor === this.globalCtors.Array && Array.isArray(obj)) return true;
		return false;
	}

	implementsIface(list, ctor) {
		for (const i of list) {
			if (i === ctor) return true;
			if (i && i.prototype && i.prototype[IFACES] && this.implementsIface(i.prototype[IFACES], ctor)) return true;
		}
		return false;
	}

	/* ------------------------------------------------------------------ */
	/* timeline                                                            */
	/* ------------------------------------------------------------------ */

	dotPath(o) {
		if (o === this.root) return '_level0';
		const names = [];
		let p = o;
		while (p && p !== this.root && !(p instanceof globalThis.flanvas.Stage)) { names.unshift(p.name); p = p._parent; }
		return (p === this.root ? '_level0.' : '') + names.join('.');
	}

	slashPath(o) {
		if (o === this.root) return '/';
		const names = [];
		let p = o;
		while (p && p !== this.root && !(p instanceof globalThis.flanvas.Stage)) { names.unshift(p.name); p = p._parent; }
		return '/' + names.join('/');
	}

	gotoFrame(clip, frame, play, clamp) {
		const F = globalThis.flanvas;
		if (!(clip instanceof F.MovieClip)) return;
		let f = frame;
		if (typeof f === 'string') {
			const lower = (x) => x.replace(/[A-Z]/g, (ch) => ch.toLowerCase()); // labels match ASCII case-insensitively
			const lab = clip.currentLabels.find(l => l.name === f) || clip.currentLabels.find(l => lower(l.name) === lower(f));
			if (lab) f = lab.frame;
			else {
				const n = this.strToNum(f);
				if (isNaN(n)) return;
				f = n;
			}
		}
		f = Math.floor(f);
		if (isNaN(f)) return;
		if (f > 0xffffffff) f %= 0x100000000;
		if (f < 1) return;
		if (f > clip.totalFrames) { if (!clamp) return; f = clip.totalFrames; } // the GotoFrame action ignores it
		if (play) clip.gotoAndPlay(f); else clip.gotoAndStop(f);
	}

	gotoFrame2(c, frame, play, bias) {
		let target = c.target;
		if (typeof frame === 'string') {
			const i = frame.lastIndexOf(':');
			if (i >= 0) { target = this.targetOf(c, frame.slice(0, i)); frame = frame.slice(i + 1); }
			const n = this.strToNum(frame);
			if (!isNaN(n)) frame = n + bias;
		} else {
			frame = this.toNum(frame) + bias;
		}
		if (target) this.gotoFrame(target, frame, play, true);
	}

	callFrame(c, frame) {
		let target = c.target;
		if (typeof frame !== 'number') frame = this.toStr(frame);
		if (typeof frame === 'string') {
			const i = frame.lastIndexOf(':');
			if (i >= 0) { target = this.targetOf(c, frame.slice(0, i)); frame = frame.slice(i + 1); }
		}
		const F = globalThis.flanvas;
		if (!(target instanceof F.MovieClip) || !target._timeline) return;
		let n;
		if (typeof frame === 'string') {
			const lab = target.currentLabels.find(l => l.name === frame);
			n = lab ? lab.frame : this.strToNum(frame);
		} else n = this.toNum(frame);
		n = Math.floor(n);
		const fr = target._timeline.frames[n - 1];
		if (!fr || !fr.actions) return;
		for (const a of fr.actions) if (a[0] === 'avm1') this.run(a[1], target);
	}

	getURL(url, target) {
		if (/^fscommand:/i.test(url)) return;
		if (this.host.getURL) this.host.getURL(url, target, this.fromUser);
	}

	/* --- dynamic clips --- */

	placeAt(parent, child, depth) {
		const d = depth + DEPTH_OFFSET;
		const old = this.instanceAtDepth(parent, d);
		if (old) this.removeClip(old, true);
		child._depth = d;
		child._as2New = false;
		if (parent._insertAtDepth) parent._insertAtDepth(child, d);
		else parent.addChild(child);
		if (this.connected(child)) this.initTree(child);
	}

	instanceAtDepth(parent, d) {
		if (!parent._children) return undefined;
		for (const ch of parent._children) if (ch._depth === d) return ch;
		return undefined;
	}

	attach(parent, linkage, name, depth, init) {
		const movie = this.host.movie;
		const id = movie && movie.data.symbols ? movie.data.symbols[linkage] : undefined;
		if (id === undefined) return undefined;
		const clip = movie.instantiate(id);
		if (!clip) return undefined;
		clip._charId = id;
		clip.name = this.toStr(name);
		this.placeAt(parent, clip, this.toInt(depth));
		this.initClip(clip, id, init);
		return clip;
	}

	/** Sets up a new clip: init object, registered class, onLoad. */
	initClip(clip, charId, init) {
		const cls = this.classes.get(charId);
		const v = cls ? (clip._as2 = Object.create(this.isObject(cls.prototype) ? cls.prototype : this.MovieClipProto)) : this.varsOf(clip);
		this.track(clip);
		if (this.isObject(init)) for (const k in init) this.setMember(clip, k, init[k]);
		if (cls) this.callValue(cls, clip, [], cls.prototype);
		clip._as2New = false;
		clip._as2LoadPending = true;
		this.queue(() => this.fireLoad(clip));
	}

	duplicate(src, name, depth, init) {
		const parent = src._parent;
		const movie = this.host.movie;
		if (!parent || src === this.root || src._charId === undefined || !movie) return undefined;
		const clip = movie.instantiate(src._charId);
		if (!clip) return undefined;
		clip._charId = src._charId;
		clip.name = this.toStr(name);
		clip._setMatrix(src._getMatrix().clone());
		clip._colorTransform = src._colorTransform.clone();
		if (src._clipEvents) clip._clipEvents = src._clipEvents;
		this.placeAt(parent, clip, this.toInt(depth));
		if (clip._clipEvents) this.clipEvent(clip, 'initialize');
		this.initClip(clip, src._charId, init);
		return clip;
	}

	removeClip(clip, force) {
		const p = clip._parent;
		if (!p || clip === this.root) return;
		if (!force && !this.removable(clip)) return;
		if (p._instances) for (const [d, inst] of p._instances) if (inst === clip) p._instances.delete(d);
		this.onRemove(p, clip);
		p.removeChild(clip);
	}

	/** Only clips made by script (AS2 depths 0..1048575) can be removed by script. */
	removable(clip) {
		const d = clip._depth === undefined ? -1 : clip._depth - DEPTH_OFFSET;
		return d >= 0 && d < 1048576;
	}

	startDrag(clip, lock, rect) {
		const F = globalThis.flanvas;
		if (!clip.startDrag) return;
		const r = rect ? new F.Rectangle(rect[0], rect[1], rect[2] - rect[0], rect[3] - rect[1]) : null;
		clip.startDrag(!!lock, r);
		this.dragging = clip;
	}

	stopDrag() { if (this.dragging && this.dragging.stopDrag) this.dragging.stopDrag(); this.dragging = null; }

	trace(v) {
		const s = this.toStr(v).replace(/\r/g, '\n');
		if (this.onTrace) this.onTrace(s); else console.log(s);
	}

	queue(fn) {
		const F = globalThis.flanvas;
		if (F && F._internal && F._internal.queueAction) F._internal.queueAction(fn); else fn();
	}

	/* ------------------------------------------------------------------ */
	/* events                                                              */
	/* ------------------------------------------------------------------ */

	/** Called by the player when the movie's root clip exists. */
	setRoot(root) {
		const F = globalThis.flanvas;
		this.root = root;
		this.varsOf(root);
		// AVM1 runs enterFrame after the timelines advance and before frame scripts
		this._afterAdvance = () => { if (root._stage) this.enterFrame(); };
		F._internal.afterAdvanceHooks.add(this._afterAdvance);
		const hookStage = () => {
			const stage = root.stage;
			if (!stage || this.stage === stage) return;
			this.stage = stage;
			const M = F.MouseEvent, K = F.KeyboardEvent;
			stage.addEventListener(M.MOUSE_DOWN, (e) => this.mouse('down', e));
			stage.addEventListener(M.MOUSE_UP, (e) => this.mouse('up', e));
			stage.addEventListener(M.MOUSE_MOVE, (e) => this.mouse('move', e));
			stage.addEventListener(M.MOUSE_WHEEL, (e) => this.broadcast(this.globalObjs.Mouse, 'onMouseWheel', [e.delta]));
			stage.addEventListener(K.KEY_DOWN, (e) => this.key(true, e));
			stage.addEventListener(K.KEY_UP, (e) => this.key(false, e));
		};
		if (root.stage) hookStage();
		root.addEventListener(F.Event.ADDED_TO_STAGE, hookStage);
	}

	/** Runs the clip events of one kind on a clip. */
	clipEvent(clip, name, keyCode) {
		const list = clip._clipEvents;
		if (!list) return;
		for (const ev of list) {
			if (ev.events.indexOf(name) < 0) continue;
			if (name === 'keyPress' && ev.key !== keyCode) continue;
			for (const a of ev.actions) if (a[0] === 'avm1') this.run(a[1], clip, { fromUser: BUTTON_EVENTS.indexOf(name) >= 0 || name === 'mouseUp' || name === 'mouseDown' || name === 'keyDown' });
		}
	}

	handler(clip, name, args, fromUser) {
		const v = clip._as2;
		if (!v) return;
		const fn = v[name];
		if (typeof fn === 'function') this.callback(fn, clip, args || [], fromUser);
	}

	liveClips() {
		const out = [];
		for (const o of this.tracked) {
			if (o._stage || o === this.root) out.push(o);
			else if (!o._parent) this.tracked.delete(o);
		}
		return out;
	}

	enterFrame() {
		for (const clip of this.liveClips().reverse()) {
			if (clip._as2Fresh) { clip._as2Fresh = false; continue; } // placed this frame
			this.clipEvent(clip, 'enterFrame');
			this.handler(clip, 'onEnterFrame');
		}
		this.syncTextVariables();
	}

	mouse(kind, e) {
		const clips = this.liveClips();
		const ev = kind === 'down' ? 'mouseDown' : kind === 'up' ? 'mouseUp' : 'mouseMove';
		const h = kind === 'down' ? 'onMouseDown' : kind === 'up' ? 'onMouseUp' : 'onMouseMove';
		const user = kind !== 'move';
		for (const clip of clips) { this.clipEvent(clip, ev); this.handler(clip, h, [], user); }
		this.broadcast(this.globalObjs.Mouse, h, [], user);
		// clips with button handlers
		const over = this.buttonClipAt(e.target);
		if (kind === 'down') {
			if (over) {
				this.pressed = over;
				this.clipEvent(over, 'press');
				this.handler(over, 'onPress', [], true);
			}
		} else if (kind === 'up') {
			const p = this.pressed;
			this.pressed = null;
			if (p) {
				const now = this.buttonClipAt(this.stage && this.stage._pick ? this.stage._pick() : e.target);
				if (now === p) { this.clipEvent(p, 'release'); this.handler(p, 'onRelease', [], true); }
				else { this.clipEvent(p, 'releaseOutside'); this.handler(p, 'onReleaseOutside', [], true); }
			}
		}
		if (over !== this.hover) {
			const old = this.hover;
			this.hover = over;
			if (old) {
				const ev2 = this.pressed === old ? 'dragOut' : 'rollOut';
				this.clipEvent(old, ev2);
				this.handler(old, this.pressed === old ? 'onDragOut' : 'onRollOut');
			}
			if (over) {
				const ev2 = this.pressed === over ? 'dragOver' : 'rollOver';
				this.clipEvent(over, ev2);
				this.handler(over, this.pressed === over ? 'onDragOver' : 'onRollOver');
			}
		}
		const F = globalThis.flanvas;
		if (F && F._internal && F._internal.drainActions) F._internal.drainActions();
	}

	buttonClipAt(target) {
		const F = globalThis.flanvas;
		for (let o = target; o && !(o instanceof F.Stage); o = o._parent) {
			if (o.enabled === false) continue;
			const v = o._as2;
			if (v && BUTTON_HANDLERS.some(h => typeof v[h] === 'function')) return o;
			if (o._clipEvents && o._clipEvents.some(ev => ev.events.some(n => BUTTON_EVENTS.indexOf(n) >= 0))) return o;
		}
		return null;
	}

	key(down, e) {
		const code = e.keyCode;
		if (down) {
			this.keys.add(code);
			this.lastKey = code;
			this.lastAscii = e.charCode || 0;
		} else this.keys.delete(code);
		const name = down ? 'keyDown' : 'keyUp';
		for (const clip of this.liveClips()) {
			this.clipEvent(clip, name);
			if (down) this.clipEvent(clip, 'keyPress', this.flashKey(e));
		}
		this.broadcast(this.globalObjs.Key, down ? 'onKeyDown' : 'onKeyUp', [], true);
		const F = globalThis.flanvas;
		if (F && F._internal && F._internal.drainActions) F._internal.drainActions();
	}

	/** The key number used by on(keyPress "<Left>") etc. */
	flashKey(e) {
		const special = { 37: 1, 39: 2, 36: 3, 35: 4, 45: 5, 46: 6, 8: 8, 13: 13, 38: 14, 40: 15, 33: 16, 34: 17, 9: 18, 27: 19 };
		return special[e.keyCode] || e.charCode || 0;
	}

	broadcast(obj, name, args, fromUser) {
		const list = obj && obj._listeners;
		if (!list || !list.length) return false;
		for (const l of Array.from(list)) {
			const fn = this.getMember(l, name);
			if (typeof fn === 'function') this.callback(fn, l, args || [], fromUser);
		}
		return true;
	}

	/** Timeline hook: an instance was placed. */
	onPlace(parent, inst, rec) {
		const F = globalThis.flanvas;
		// Flash names unnamed timeline instances instance1, instance2, ...
		if (!rec || rec.name === undefined) inst.name = 'instance' + (this.instanceCount = (this.instanceCount || 0) + 1);
		if (inst instanceof F.TextField && inst.variable) this.bindText(inst);
		if (rec && rec.clipActions) {
			inst._clipEvents = rec.clipActions;
			if (rec.clipActions.some(ev => ev.events.some(n => BUTTON_EVENTS.indexOf(n) >= 0)) && 'buttonMode' in inst) inst.buttonMode = true;
		}
		inst._as2New = true;
		// a clip's own children are placed while it is built, before it is on the timeline: they are
		// initialized with it, parents first
		if (this.connected(inst)) this.initTree(inst);
	}

	/** Runs initialize/construct for a newly connected subtree, then queues load events. */
	initTree(inst) {
		const list = [];
		const walk = (o) => {
			if (o._as2New) { list.push(o); o._as2New = false; }
			if (o._children) for (const ch of o._children) walk(ch);
		};
		walk(inst);
		for (const o of list) {
			const cls = this.classes.get(o._charId);
			if (cls) { o._as2 = Object.create(this.isObject(cls.prototype) ? cls.prototype : this.MovieClipProto); this.track(o); }
			if (o._clipEvents) { this.track(o); this.clipEvent(o, 'initialize'); }
		}
		for (const o of list) {
			const cls = this.classes.get(o._charId);
			if (cls) this.callback(cls, o, []);
			if (o._clipEvents) this.clipEvent(o, 'construct');
			o._as2Fresh = true;
			if (cls || o._clipEvents) {
				o._as2LoadPending = true;
				this.queue(() => this.fireLoad(o));
			}
		}
	}

	connected(o) {
		for (; o; o = o._parent) if (o === this.root) return true;
		return false;
	}

	/** onClipEvent(load) / onLoad: just before the clip's first frame script. */
	fireLoad(o) {
		if (!o._as2LoadPending) return;
		o._as2LoadPending = false;
		this.clipEvent(o, 'load');
		this.handler(o, 'onLoad');
	}

	/** Called by the player before a clip's frame script runs. */
	beforeFrame(clip) { if (clip._as2LoadPending) this.fireLoad(clip); }

	/** Timeline hook (and removeMovieClip): an instance is about to be removed. */
	onRemove(parent, inst) {
		const list = [];
		const walk = (o) => { if (o._children) for (const ch of o._children) walk(ch); list.push(o); };
		walk(inst);
		for (const o of list) {
			if (o._clipEvents) this.clipEvent(o, 'unload');
			this.handler(o, 'onUnload');
			this.tracked.delete(o);
			this.textVars.delete(o);
			if (this.hover === o) this.hover = null;
			if (this.pressed === o) this.pressed = null;
		}
	}

	/* --- text field variables --- */

	bindText(tf) {
		if (!tf.variable) { this.textVars.delete(tf); return; }
		this.textVars.add(tf);
		const scopeClip = tf._parent;
		if (!scopeClip) return;
		const c = this._ctx(new Uint8Array(0), scopeClip, scopeClip, [this.global, scopeClip], this.registers, []);
		const val = this.getVariable(c, tf.variable);
		if (val === undefined) this.setVariable(c, tf.variable, tf.text);
		tf._as2Shown = undefined;
		this.syncText(tf);
	}

	syncText(tf) {
		const scopeClip = tf._parent;
		if (!scopeClip || !tf.variable) return;
		const c = this._ctx(new Uint8Array(0), scopeClip, scopeClip, [this.global, scopeClip], this.registers, []);
		if (tf.type === 'input' && tf._as2Shown !== undefined && tf.text !== tf._as2Shown) {
			this.setVariable(c, tf.variable, tf.text);
			tf._as2Shown = tf.text;
			return;
		}
		const val = this.getVariable(c, tf.variable);
		const s = val === undefined ? '' : this.toStr(val);
		if (s !== tf._as2Shown) {
			if (tf._as2html || /<[a-z]/i.test(s) && tf.htmlText !== undefined && tf._swfHtml) tf.htmlText = s; else tf.text = s;
			tf._as2Shown = tf.text;
		}
	}

	/** A bound text field's text was set: store it in its variable. */
	pushText(tf) {
		const scopeClip = tf._parent;
		if (!scopeClip || !tf.variable) return;
		const c = this._ctx(new Uint8Array(0), scopeClip, scopeClip, [this.global, scopeClip], this.registers, []);
		this.setVariable(c, tf.variable, tf.text);
		tf._as2Shown = tf.text;
	}

	syncTextVariables() {
		for (const tf of this.textVars) {
			if (!tf._parent) { this.textVars.delete(tf); continue; }
			this.syncText(tf);
		}
	}

	dispose() {
		const F = globalThis.flanvas;
		if (this._afterAdvance && F) F._internal.afterAdvanceHooks.delete(this._afterAdvance);
		for (const [id, t] of this.timers) { clearInterval(t); clearTimeout(t); }
		this.timers.clear();
		this.tracked.clear();
		this.textVars.clear();
	}

	/* ------------------------------------------------------------------ */
	/* built-in objects                                                    */
	/* ------------------------------------------------------------------ */

	newObject() { return Object.create(this.ObjectProto); }
	box(v) {
		const o = typeof v === 'string' ? new String(v) : typeof v === 'number' ? new Number(v) : new Boolean(v);
		Object.setPrototypeOf(o, typeof v === 'string' ? this.StringProto : typeof v === 'number' ? this.NumberProto : this.BooleanProto);
		return o;
	}
	newArray(items) { const a = items ? Array.from(items) : []; Object.setPrototypeOf(a, this.ArrayProto); return a; }

	_setupGlobals() {
		const avm = this;
		const F = () => globalThis.flanvas;
		const def = (obj, name, value) => hidden(obj, name, value);
		const fn = (obj, name, f) => { def(obj, name, f); Object.setPrototypeOf(f, FunctionProto); return f; };
		const num = (v) => avm.toNum(v);
		const str = (v) => avm.toStr(v);

		const ObjectProto = this.ObjectProto = Object.create(Object.prototype);
		const FunctionProto = this.FunctionProto = Object.create(Function.prototype);
		const native = (f, ctorFn) => { Object.setPrototypeOf(f, FunctionProto); if (ctorFn) def(f, NEW, ctorFn); return f; };

		/* Object */
		fn(ObjectProto, 'toString', function () { return avm.isDisplay(this) ? avm.dotPath(this) : '[object Object]'; });
		fn(ObjectProto, 'toLocaleString', function () { return '[object Object]'; });
		fn(ObjectProto, 'valueOf', function () { return this; });
		fn(ObjectProto, 'hasOwnProperty', function (name) {
			const o = avm.isDisplay(this) ? avm.varsOf(this) : this;
			return avm.isObject(o) && Object.prototype.hasOwnProperty.call(o, str(name));
		});
		fn(ObjectProto, 'isPrototypeOf', function (o) {
			if (!avm.isObject(o)) return false;
			for (let p = Object.getPrototypeOf(avm.isDisplay(o) ? avm.varsOf(o) : o); p; p = Object.getPrototypeOf(p)) if (p === this) return true;
			return false;
		});
		fn(ObjectProto, 'isPropertyEnumerable', function (name) {
			const o = avm.isDisplay(this) ? avm.varsOf(this) : this;
			return avm.isObject(o) && Object.prototype.propertyIsEnumerable.call(o, str(name));
		});
		fn(ObjectProto, 'addProperty', function (name, getter, setter) {
			if (typeof getter !== 'function') return false;
			const o = avm.isDisplay(this) ? avm.varsOf(this) : this;
			const self = this;
			Object.defineProperty(o, str(name), {
				get() { return avm.callValue(getter, self, []); },
				set(v) { if (typeof setter === 'function') avm.callValue(setter, self, [v]); },
				enumerable: true, configurable: true
			});
			return true;
		});
		fn(ObjectProto, 'watch', function () { avm.warn('Object.watch is not supported'); return false; });
		fn(ObjectProto, 'unwatch', function () { return false; });
		const ObjectCtor = native(function (v) { return avm.isObject(v) ? v : avm.newObject(); }, (args) => avm.isObject(args[0]) ? args[0] : avm.newObject());
		ObjectCtor.prototype = ObjectProto;
		def(ObjectProto, 'constructor', ObjectCtor);
		fn(ObjectCtor, 'registerClass', function (name, ctor) {
			const movie = avm.host.movie;
			const id = movie && movie.data.symbols ? movie.data.symbols[str(name)] : undefined;
			if (id === undefined) return false;
			if (typeof ctor === 'function') avm.classes.set(id, ctor); else avm.classes.delete(id);
			return true;
		});

		/* Function */
		fn(FunctionProto, 'toString', function () { return '[type Function]'; });
		fn(FunctionProto, 'call', function (thisArg, ...args) { return avm.callValue(this, thisArg, args); });
		fn(FunctionProto, 'apply', function (thisArg, args) { return avm.callValue(this, thisArg, args ? Array.from(args) : []); });
		const FunctionCtor = native(function () { return avm.newObject(); }, () => avm.newObject());
		FunctionCtor.prototype = FunctionProto;

		/* Array */
		const ArrayProto = this.ArrayProto = Object.create(Array.prototype);
		const arr = (a) => avm.newArray(a);
		const sortValues = (a, compare, opts) => {
			opts = opts | 0;
			const ci = opts & 1, desc = opts & 2, unique = opts & 4, indexed = opts & 8, numeric = opts & 16;
			let cmp;
			if (typeof compare === 'function') cmp = (x, y) => avm.toNum(avm.callValue(compare, undefined, [x, y]));
			else if (numeric) cmp = (x, y) => { const p = avm.toNum(x), q = avm.toNum(y); return p < q ? -1 : p > q ? 1 : 0; };
			else cmp = (x, y) => {
				if (x === undefined) return y === undefined ? 0 : 1;
				if (y === undefined) return -1;
				let p = avm.toStr(x), q = avm.toStr(y);
				if (ci) { p = p.toLowerCase(); q = q.toLowerCase(); }
				return p < q ? -1 : p > q ? 1 : 0;
			};
			const idx = Array.from(a.keys());
			const vals = Array.from(a);
			idx.sort((i, j) => { const r = cmp(vals[i], vals[j]); return desc ? -r : r; });
			if (unique) for (let k = 1; k < idx.length; ++k) if (cmp(vals[idx[k - 1]], vals[idx[k]]) === 0) return 0;
			if (indexed) return arr(idx);
			for (let k = 0; k < idx.length; ++k) a[k] = vals[idx[k]];
			return a;
		};
		const joinAll = (a, sep) => { let out = ''; for (let i = 0; i < a.length; ++i) { if (i) out += sep; out += str(a[i]); } return out; };
		fn(ArrayProto, 'toString', function () { return joinAll(this, ','); });
		fn(ArrayProto, 'valueOf', function () { return this; });
		fn(ArrayProto, 'join', function (sep) { return joinAll(this, sep === undefined ? ',' : str(sep)); });
		fn(ArrayProto, 'concat', function (...items) {
			const out = arr(this);
			for (const it of items) if (Array.isArray(it)) for (const x of it) out.push(x); else out.push(it);
			return out;
		});
		fn(ArrayProto, 'slice', function (a, b) { return arr(Array.prototype.slice.call(this, a === undefined ? 0 : avm.toInt(a), b === undefined ? undefined : avm.toInt(b))); });
		fn(ArrayProto, 'splice', function (...args) {
			if (!args.length) return undefined;
			const len = this.length;
			let s = avm.toInt(args[0]);
			s = s < 0 ? Math.max(0, len + s) : Math.min(s, len);
			if (args.length === 1) return arr(Array.prototype.splice.call(this, s));
			if (args[1] === undefined) return undefined;
			const n = avm.toInt(args[1]);
			if (n < 0) return undefined;
			return arr(Array.prototype.splice.call(this, s, n, ...args.slice(2)));
		});
		fn(ArrayProto, 'reverse', function () { Array.prototype.reverse.call(this); return this; });
		fn(ArrayProto, 'push', function (...items) { return Array.prototype.push.apply(this, items); });
		fn(ArrayProto, 'pop', function () { return Array.prototype.pop.call(this); });
		fn(ArrayProto, 'shift', function () { return Array.prototype.shift.call(this); });
		fn(ArrayProto, 'unshift', function (...items) { return Array.prototype.unshift.apply(this, items); });
		fn(ArrayProto, 'sort', function (...args) {
			if (!args.length) return sortValues(this, null, 0);
			if (typeof args[0] === 'function') return sortValues(this, args[0], args[1]);
			if (typeof args[0] === 'number') return sortValues(this, null, args[0]);
			return undefined;
		});
		fn(ArrayProto, 'sortOn', function (field, opts) {
			const fields = Array.isArray(field) ? Array.from(field) : [field];
			const optList = Array.isArray(opts) ? Array.from(opts) : fields.map(() => opts);
			const self = this;
			const cmpFor = (k) => {
				const o = optList[k] | 0, f = str(fields[k]);
				return (x, y) => {
					let p = avm.getMember(x, f), q = avm.getMember(y, f);
					let r;
					if (o & 16) { p = avm.toNum(p); q = avm.toNum(q); r = p < q ? -1 : p > q ? 1 : 0; }
					else { p = str(p); q = str(q); if (o & 1) { p = p.toLowerCase(); q = q.toLowerCase(); } r = p < q ? -1 : p > q ? 1 : 0; }
					return o & 2 ? -r : r;
				};
			};
			const cmps = fields.map((f, k) => cmpFor(k));
			const vals = Array.from(self);
			const idx = Array.from(self.keys()).sort((i, j) => { for (const c of cmps) { const r = c(vals[i], vals[j]); if (r) return r; } return 0; });
			if ((optList[0] | 0) & 8) return arr(idx);
			for (let k = 0; k < idx.length; ++k) self[k] = vals[idx[k]];
			return self;
		});
		const ArrayCtor = native(function (...args) { return makeArray(args); }, (args) => makeArray(args));
		const makeArray = (args) => {
			if (args.length === 1 && typeof args[0] === 'number') { const a = arr([]); a.length = Math.max(0, avm.toInt(args[0])); return a; }
			return arr(args);
		};
		ArrayCtor.prototype = ArrayProto;
		def(ArrayProto, 'constructor', ArrayCtor);
		Object.assign(ArrayCtor, { CASEINSENSITIVE: 1, DESCENDING: 2, UNIQUESORT: 4, RETURNINDEXEDARRAY: 8, NUMERIC: 16 });

		/* String */
		const StringProto = this.StringProto = Object.create(ObjectProto);
		// boxed primitives keep their internal value even though their prototype is an AS2 one
		const unbox = (proto, t) => { try { return proto.valueOf.call(t); } catch (e) { return undefined; } };
		const S = (t) => { const u = typeof t === 'object' && t !== null ? unbox(String.prototype, t) : undefined; return avm.toStr(u !== undefined ? u : t); };
		fn(StringProto, 'toString', function () { return S(this); });
		fn(StringProto, 'valueOf', function () { return S(this); });
		fn(StringProto, 'charAt', function (i) { const s = S(this), n = avm.toInt(i); return n < 0 ? '' : s.charAt(n); });
		fn(StringProto, 'charCodeAt', function (i) { const s = S(this), n = avm.toInt(i); return n < 0 || n >= s.length ? NaN : s.charCodeAt(n); });
		fn(StringProto, 'concat', function (...a) { return S(this) + a.map(str).join(''); });
		fn(StringProto, 'indexOf', function (x, from) { return S(this).indexOf(str(x), from === undefined ? 0 : avm.toInt(from)); });
		fn(StringProto, 'lastIndexOf', function (x, from) { const s = S(this); return from === undefined ? s.lastIndexOf(str(x)) : (avm.toInt(from) < 0 ? -1 : s.lastIndexOf(str(x), avm.toInt(from))); });
		fn(StringProto, 'slice', function (a, b) { return S(this).slice(avm.toInt(a), b === undefined ? undefined : avm.toInt(b)); });
		fn(StringProto, 'substr', function (a, n) { return S(this).substr(avm.toInt(a), n === undefined ? undefined : avm.toInt(n)); });
		fn(StringProto, 'substring', function (a, b) { return S(this).substring(Math.max(0, avm.toInt(a)), b === undefined ? undefined : Math.max(0, avm.toInt(b))); });
		fn(StringProto, 'toLowerCase', function () { return S(this).toLowerCase(); });
		fn(StringProto, 'toUpperCase', function () { return S(this).toUpperCase(); });
		fn(StringProto, 'split', function (sep, limit) {
			const s = S(this);
			if (sep === undefined) return arr([s]);
			let parts = s.split(str(sep));
			if (limit !== undefined) parts = parts.slice(0, Math.max(0, avm.toInt(limit)));
			return arr(parts);
		});
		const StringCtor = native(function (v) { return arguments.length ? str(v) : ''; }, (args) => {
			const o = new String(args.length ? str(args[0]) : '');
			Object.setPrototypeOf(o, StringProto);
			return o;
		});
		StringCtor.prototype = StringProto;
		def(StringProto, 'constructor', StringCtor);
		fn(StringCtor, 'fromCharCode', function (...codes) { return String.fromCharCode(...codes.map(c => avm.toInt(c) & 0xffff)); });
		Object.defineProperty(StringProto, 'length', { get() { return S(this).length; }, configurable: true, enumerable: false });

		/* Number / Boolean */
		const NumberProto = this.NumberProto = Object.create(ObjectProto);
		const N = (t) => { if (typeof t === 'number') return t; const u = typeof t === 'object' && t !== null ? unbox(Number.prototype, t) : undefined; return u !== undefined ? u : NaN; };
		fn(NumberProto, 'toString', function (radix) {
			const n = N(this), r = radix === undefined ? 10 : avm.toInt(radix);
			if (r === 10 || r < 2 || r > 36 || isNaN(n)) return avm.numToStr(n);
			return (n < 0 ? '-' : '') + Math.abs(Math.trunc(n)).toString(r);
		});
		fn(NumberProto, 'valueOf', function () { return N(this); });
		const NumberCtor = native(function (v) { return arguments.length ? num(v) : 0; }, (args) => {
			const o = new Number(args.length ? num(args[0]) : 0);
			Object.setPrototypeOf(o, NumberProto);
			return o;
		});
		NumberCtor.prototype = NumberProto;
		def(NumberProto, 'constructor', NumberCtor);
		Object.assign(NumberCtor, { MAX_VALUE: Number.MAX_VALUE, MIN_VALUE: Number.MIN_VALUE, NaN: NaN, NEGATIVE_INFINITY: -Infinity, POSITIVE_INFINITY: Infinity });
		const BooleanProto = this.BooleanProto = Object.create(ObjectProto);
		const B = (t) => { if (typeof t === 'boolean') return t; const u = typeof t === 'object' && t !== null ? unbox(Boolean.prototype, t) : undefined; return u === true; };
		fn(BooleanProto, 'toString', function () { return B(this) ? 'true' : 'false'; });
		fn(BooleanProto, 'valueOf', function () { return B(this); });
		const BooleanCtor = native(function (v) { return avm.toBool(v); }, (args) => {
			const o = new Boolean(avm.toBool(args[0]));
			Object.setPrototypeOf(o, BooleanProto);
			return o;
		});
		BooleanCtor.prototype = BooleanProto;
		def(BooleanProto, 'constructor', BooleanCtor);

		/* Math */
		const MathObj = this.newObject();
		for (const k of ['abs', 'acos', 'asin', 'atan', 'ceil', 'cos', 'exp', 'floor', 'log', 'sin', 'sqrt', 'tan']) {
			fn(MathObj, k, function (x) { return Math[k](num(x)); });
		}
		fn(MathObj, 'round', function (x) { return Math.round(num(x)); });
		fn(MathObj, 'atan2', function (y, x) { return Math.atan2(num(y), num(x)); });
		fn(MathObj, 'pow', function (x, y) { return Math.pow(num(x), num(y)); });
		fn(MathObj, 'random', function () { return Math.random(); });
		fn(MathObj, 'max', function (...a) { return a.length ? Math.max(...a.map(num)) : -Infinity; });
		fn(MathObj, 'min', function (...a) { return a.length ? Math.min(...a.map(num)) : Infinity; });
		for (const k of ['E', 'LN10', 'LN2', 'LOG10E', 'LOG2E', 'PI', 'SQRT1_2', 'SQRT2']) def(MathObj, k, Math[k]);

		/* Date */
		const DateProto = Object.create(Date.prototype);
		const DateCtor = native(function () { return new Date().toString(); }, (args) => {
			const d = args.length === 0 ? new Date() : args.length === 1 ? new Date(num(args[0])) : new Date(...args.map(num));
			Object.setPrototypeOf(d, DateProto);
			return d;
		});
		DateCtor.prototype = DateProto;
		fn(DateCtor, 'UTC', function (...a) { return Date.UTC(...a.map(num)); });
		fn(DateProto, 'toString', function () {
			const d = this;
			const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
			const p2 = (n) => (n < 10 ? '0' : '') + n;
			const off = -Date.prototype.getTimezoneOffset.call(d);
			const tz = 'GMT' + (off >= 0 ? '+' : '-') + p2(Math.floor(Math.abs(off) / 60)) + p2(Math.abs(off) % 60);
			const g = (m) => Date.prototype[m].call(d);
			return days[g('getDay')] + ' ' + months[g('getMonth')] + ' ' + g('getDate') + ' ' + p2(g('getHours')) + ':' + p2(g('getMinutes')) + ':' + p2(g('getSeconds')) + ' ' + tz + ' ' + g('getFullYear');
		});

		/* Error */
		const ErrorProto = Object.create(ObjectProto);
		def(ErrorProto, 'name', 'Error');
		def(ErrorProto, 'message', 'Error');
		fn(ErrorProto, 'toString', function () { return str(avm.getMember(this, 'message')); });
		const ErrorCtor = native(function (msg) { return makeErr([msg]); }, (args) => makeErr(args));
		const makeErr = (args) => { const e = Object.create(ErrorProto); if (args[0] !== undefined) e.message = args[0]; return e; };
		ErrorCtor.prototype = ErrorProto;

		/* MovieClip, Button, TextField */
		const MC = this.MovieClipProto = Object.create(ObjectProto);
		const self = (t) => (avm.isDisplay(t) ? t : null);
		const mcFn = (name, f) => fn(MC, name, function (...a) { const t = self(this); return t ? f(t, ...a) : undefined; });
		mcFn('play', (t) => { if (t.play) t.play(); });
		mcFn('stop', (t) => { if (t.stop) t.stop(); });
		mcFn('nextFrame', (t) => { if (t.nextFrame) t.nextFrame(); });
		mcFn('prevFrame', (t) => { if (t.prevFrame) t.prevFrame(); });
		mcFn('gotoAndPlay', (t, f) => avm.gotoFrame(t, typeof f === 'string' ? f : num(f), true, true));
		mcFn('gotoAndStop', (t, f) => avm.gotoFrame(t, typeof f === 'string' ? f : num(f), false, true));
		mcFn('getBytesLoaded', () => 1000);
		mcFn('getBytesTotal', () => 1000);
		mcFn('getSWFVersion', () => avm.version);
		mcFn('attachMovie', (t, id, name, depth, init) => avm.attach(t, str(id), name, depth, init));
		mcFn('createEmptyMovieClip', (t, name, depth) => {
			const clip = new (F().MovieClip)();
			clip.name = str(name);
			avm.placeAt(t, clip, avm.toInt(depth));
			avm.varsOf(clip);
			return clip;
		});
		mcFn('duplicateMovieClip', (t, name, depth, init) => avm.duplicate(t, name, avm.toInt(depth), init));
		mcFn('removeMovieClip', (t) => { if (avm.removable(t)) avm.removeClip(t, true); });
		mcFn('unloadMovie', (t) => { if (t.removeChildren) t.removeChildren(); if (t.stop) t.stop(); });
		mcFn('loadMovie', () => { avm.warn('loadMovie is not supported'); });
		mcFn('loadVariables', () => { avm.warn('loadVariables is not supported'); });
		mcFn('getDepth', (t) => (t._depth === undefined ? 0 : t._depth - DEPTH_OFFSET));
		mcFn('getNextHighestDepth', (t) => {
			let max = -1;
			for (const ch of t._children || []) if (ch._depth !== undefined) max = Math.max(max, ch._depth - DEPTH_OFFSET);
			return Math.max(0, max + 1);
		});
		mcFn('getInstanceAtDepth', (t, d) => avm.instanceAtDepth(t, avm.toInt(d) + DEPTH_OFFSET));
		mcFn('swapDepths', (t, other) => {
			const p = t._parent;
			if (!p || !p._children) return;
			let o, d;
			if (avm.isDisplay(other)) { if (other._parent !== p) return; o = other; d = other._depth; }
			else { d = avm.toInt(other) + DEPTH_OFFSET; o = avm.instanceAtDepth(p, d); }
			const mine = t._depth;
			if (p._instances) for (const [k, inst] of p._instances) if (inst === t || inst === o) p._instances.delete(k);
			p.removeChild(t);
			if (o) { p.removeChild(o); o._depth = mine; p._insertAtDepth ? p._insertAtDepth(o, mine) : p.addChild(o); }
			t._depth = d;
			p._insertAtDepth ? p._insertAtDepth(t, d) : p.addChild(t);
		});
		mcFn('getBounds', (t, space) => {
			const target = avm.isDisplay(space) ? space : (space === undefined ? t : avm.resolvePath({ target: t, base: t, thisObj: t, scope: [avm.global, t] }, str(space)));
			const r = t.getBounds(avm.isDisplay(target) ? target : t);
			const o = avm.newObject();
			if (r.width === 0 && r.height === 0 && r.x === 0 && r.y === 0 && t._getLocalBounds().empty) {
				Object.assign(o, { xMin: 6710886.35, xMax: 6710886.35, yMin: 6710886.35, yMax: 6710886.35 });
			} else Object.assign(o, { xMin: r.x, xMax: r.x + r.width, yMin: r.y, yMax: r.y + r.height });
			return o;
		});
		def(MC, 'getRect', MC.getBounds);
		mcFn('hitTest', (t, x, y, shape) => {
			if (avm.isDisplay(x)) return t.hitTestObject ? t.hitTestObject(x) : false;
			return t.hitTestPoint ? t.hitTestPoint(num(x), num(y), avm.toBool(shape)) : false;
		});
		mcFn('localToGlobal', (t, pt) => { if (!avm.isObject(pt)) return; const p = t.localToGlobal(new (F().Point)(num(pt.x), num(pt.y))); pt.x = p.x; pt.y = p.y; });
		mcFn('globalToLocal', (t, pt) => { if (!avm.isObject(pt)) return; const p = t.globalToLocal(new (F().Point)(num(pt.x), num(pt.y))); pt.x = p.x; pt.y = p.y; });
		mcFn('setMask', (t, m) => { t.mask = avm.isDisplay(m) ? m : null; return true; });
		mcFn('startDrag', (t, lock, l, tp, r, b) => avm.startDrag(t, avm.toBool(lock), l === undefined ? null : [num(l), num(tp), num(r), num(b)]));
		mcFn('stopDrag', () => avm.stopDrag());
		mcFn('createTextField', (t, name, depth, x, y, w, h) => {
			const tf = new (F().TextField)();
			tf.name = str(name);
			tf.x = num(x); tf.y = num(y); tf.width = num(w); tf.height = num(h);
			const fmt = tf.defaultTextFormat;
			fmt.font = 'Times New Roman'; fmt.size = 12; fmt.color = 0;
			tf.defaultTextFormat = fmt;
			avm.placeAt(t, tf, avm.toInt(depth));
			avm.varsOf(tf);
			return avm.version >= 8 ? tf : undefined;
		});
		mcFn('getURL', (t, url, win) => avm.getURL(str(url), win === undefined ? '' : str(win)));
		const g = (t) => t.graphics;
		mcFn('clear', (t) => { if (g(t)) g(t).clear(); });
		mcFn('beginFill', (t, rgb, alpha) => { if (g(t) && rgb !== undefined) g(t).beginFill(avm.toInt(rgb) & 0xffffff, alpha === undefined ? 1 : num(alpha) / 100); });
		mcFn('beginGradientFill', (t, type, colors, alphas, ratios, m) => {
			if (!g(t) || !Array.isArray(colors)) return;
			g(t).beginGradientFill(str(type), Array.from(colors).map(c => avm.toInt(c)), Array.from(alphas || []).map(a => num(a) / 100), Array.from(ratios || []).map(num), avm.gradientMatrix(m));
		});
		mcFn('lineStyle', (t, w, rgb, alpha, hint, noScale, caps, joints, miter) => {
			if (!g(t)) return;
			if (w === undefined) { g(t).lineStyle(); return; }
			g(t).lineStyle(num(w), rgb === undefined ? 0 : avm.toInt(rgb) & 0xffffff, alpha === undefined ? 1 : num(alpha) / 100, !!hint,
				noScale === undefined ? 'normal' : str(noScale), caps === undefined ? null : str(caps), joints === undefined ? null : str(joints), miter === undefined ? 3 : num(miter));
		});
		mcFn('moveTo', (t, x, y) => { if (g(t)) g(t).moveTo(num(x), num(y)); });
		mcFn('lineTo', (t, x, y) => { if (g(t)) g(t).lineTo(num(x), num(y)); });
		mcFn('curveTo', (t, cx, cy, x, y) => { if (g(t)) g(t).curveTo(num(cx), num(cy), num(x), num(y)); });
		mcFn('endFill', (t) => { if (g(t)) g(t).endFill(); });
		mcFn('attachAudio', () => {});
		mcFn('getTextSnapshot', () => undefined);
		mcFn('getInstanceAtDepth', (t, d) => avm.instanceAtDepth(t, avm.toInt(d) + DEPTH_OFFSET));
		const MovieClipCtor = native(function () { return undefined; }, () => avm.newObject());
		MovieClipCtor.prototype = MC;
		def(MC, 'constructor', MovieClipCtor);

		const ButtonProto = this.ButtonProto = Object.create(ObjectProto);
		fn(ButtonProto, 'getDepth', function () { return avm.isDisplay(this) && this._depth !== undefined ? this._depth - DEPTH_OFFSET : 0; });
		const ButtonCtor = native(function () { return undefined; }, () => avm.newObject());
		ButtonCtor.prototype = ButtonProto;

		const TF = this.TextFieldProto = Object.create(ObjectProto);
		const tfFn = (name, f) => fn(TF, name, function (...a) { const t = self(this); return t ? f(t, ...a) : undefined; });
		tfFn('removeTextField', (t) => { if (avm.removable(t)) avm.removeClip(t, true); });
		tfFn('getDepth', (t) => (t._depth === undefined ? 0 : t._depth - DEPTH_OFFSET));
		tfFn('swapDepths', (t, d) => MC.swapDepths.call(t, d));
		tfFn('setTextFormat', (t, a, b, c) => {
			const fmt = avm.isObject(c) ? c : avm.isObject(b) ? b : a;
			if (!avm.isObject(fmt)) return;
			const f = avm.toFlanvasFormat(fmt, t.defaultTextFormat);
			if (t.setTextFormat) t.setTextFormat(f); else t.defaultTextFormat = f;
		});
		tfFn('setNewTextFormat', (t, fmt) => { if (avm.isObject(fmt)) t.defaultTextFormat = avm.toFlanvasFormat(fmt, t.defaultTextFormat); });
		tfFn('getTextFormat', (t) => avm.fromFlanvasFormat(t.defaultTextFormat));
		tfFn('getNewTextFormat', (t) => avm.fromFlanvasFormat(t.defaultTextFormat));
		tfFn('replaceSel', (t, s) => { t.text += str(s); });
		tfFn('replaceText', (t, a, b, s) => { const x = t.text; t.text = x.slice(0, avm.toInt(a)) + str(s) + x.slice(avm.toInt(b)); });
		const TextFieldCtor = native(function () { return undefined; }, () => avm.newObject());
		TextFieldCtor.prototype = TF;

		const TextFormatCtor = native(function () { return undefined; }, (args) => {
			const o = avm.newObject();
			const names = ['font', 'size', 'color', 'bold', 'italic', 'underline', 'url', 'target', 'align', 'leftMargin', 'rightMargin', 'indent', 'leading'];
			for (const n of names.concat(['blockIndent', 'bullet', 'kerning', 'letterSpacing', 'tabStops'])) o[n] = null;
			names.forEach((n, i) => { if (args[i] !== undefined) o[n] = args[i]; });
			return o;
		});

		/* Color */
		const ColorProto = Object.create(ObjectProto);
		const colorTarget = (t) => {
			let target = t.target;
			if (!avm.isDisplay(target) && typeof target === 'string' && target !== '' && avm.root) {
				target = avm.resolvePath({ target: avm.root, base: avm.root, thisObj: avm.root, scope: [avm.global, avm.root] }, str(target));
			}
			return avm.isDisplay(target) ? target : null;
		};
		const int16 = (x) => (x << 16) >> 16;
		const fixMult = (v) => { const n = num(v); return isFinite(n) ? int16(Math.trunc(n * 2.56)) / 256 : 0; };
		const fixOff = (v) => { const n = num(v); return isFinite(n) ? int16(Math.trunc(n)) : 0; };
		fn(ColorProto, 'setRGB', function (rgb) {
			const t = colorTarget(this); if (!t) return;
			const v = avm.toInt(rgb), ct = t.transform.colorTransform;
			ct.redMultiplier = ct.greenMultiplier = ct.blueMultiplier = 0;
			ct.redOffset = (v >> 16) & 255; ct.greenOffset = (v >> 8) & 255; ct.blueOffset = v & 255;
			t.transform.colorTransform = ct;
		});
		fn(ColorProto, 'getRGB', function () {
			const t = colorTarget(this); if (!t) return undefined;
			const ct = t.transform.colorTransform;
			return (ct.redOffset << 16) | (ct.greenOffset << 8) | ct.blueOffset;
		});
		fn(ColorProto, 'setTransform', function (o) {
			const t = colorTarget(this); if (!t || !avm.isObject(o)) return;
			const ct = t.transform.colorTransform;
			// only the object's own properties count
			const own = (k) => Object.prototype.hasOwnProperty.call(o, k);
			const m = (k, cur) => (own(k) ? fixMult(o[k]) : cur), a = (k, cur) => (own(k) ? fixOff(o[k]) : cur);
			ct.redMultiplier = m('ra', ct.redMultiplier); ct.greenMultiplier = m('ga', ct.greenMultiplier);
			ct.blueMultiplier = m('ba', ct.blueMultiplier); ct.alphaMultiplier = m('aa', ct.alphaMultiplier);
			ct.redOffset = a('rb', ct.redOffset); ct.greenOffset = a('gb', ct.greenOffset);
			ct.blueOffset = a('bb', ct.blueOffset); ct.alphaOffset = a('ab', ct.alphaOffset);
			t.transform.colorTransform = ct;
		});
		fn(ColorProto, 'getTransform', function () {
			const t = colorTarget(this); if (!t) return undefined;
			const ct = t.transform.colorTransform, o = avm.newObject();
			Object.assign(o, { ra: ct.redMultiplier * 100, rb: ct.redOffset, ga: ct.greenMultiplier * 100, gb: ct.greenOffset,
				ba: ct.blueMultiplier * 100, bb: ct.blueOffset, aa: ct.alphaMultiplier * 100, ab: ct.alphaOffset });
			return o;
		});
		const ColorCtor = native(function () { return undefined; }, (args) => {
			const o = Object.create(ColorProto);
			hidden(o, 'target', args[0]);
			return o;
		});
		ColorCtor.prototype = ColorProto;

		/* AsBroadcaster */
		const BroadcasterObj = native(function () { return undefined; }, () => avm.newObject());
		const initBroadcaster = (o) => {
			if (!avm.isObject(o)) return;
			def(o, '_listeners', avm.newArray());
			def(o, 'addListener', native(function (l) { const list = this._listeners; if (!list) return false; const i = list.indexOf(l); if (i < 0) list.push(l); return true; }));
			def(o, 'removeListener', native(function (l) { const list = this._listeners; if (!list) return false; const i = list.indexOf(l); if (i < 0) return false; list.splice(i, 1); return true; }));
			def(o, 'broadcastMessage', native(function (name, ...args) { return avm.broadcast(this, str(name), args) ? true : undefined; }));
		};
		fn(BroadcasterObj, 'initialize', function (o) { initBroadcaster(o); });

		/* Key, Mouse, Stage */
		const KeyObj = this.newObject();
		initBroadcaster(KeyObj);
		Object.assign(KeyObj, { BACKSPACE: 8, CAPSLOCK: 20, CONTROL: 17, DELETEKEY: 46, DOWN: 40, END: 35, ENTER: 13, ESCAPE: 27, HOME: 36,
			INSERT: 45, LEFT: 37, PGDN: 34, PGUP: 33, RIGHT: 39, SHIFT: 16, SPACE: 32, TAB: 9, UP: 38, ALT: 18 });
		for (const k of Object.keys(KeyObj)) if (typeof KeyObj[k] === 'number') def(KeyObj, k, KeyObj[k]);
		fn(KeyObj, 'isDown', function (code) { return avm.keys.has(avm.toInt(code)); });
		fn(KeyObj, 'isToggled', function () { return false; });
		fn(KeyObj, 'getCode', function () { return avm.lastKey; });
		fn(KeyObj, 'getAscii', function () { return avm.lastAscii; });
		const MouseObj = this.newObject();
		initBroadcaster(MouseObj);
		fn(MouseObj, 'hide', function () { const s = avm.stage; if (s && s._canvas) s._canvas.style.cursor = 'none'; return 1; });
		fn(MouseObj, 'show', function () { const s = avm.stage; if (s && s._canvas) s._canvas.style.cursor = ''; return 0; });
		const StageObj = this.newObject();
		initBroadcaster(StageObj);
		Object.defineProperty(StageObj, 'width', { get() { return avm.host.width || (avm.stage ? avm.stage.stageWidth : 0); }, enumerable: false });
		Object.defineProperty(StageObj, 'height', { get() { return avm.host.height || (avm.stage ? avm.stage.stageHeight : 0); }, enumerable: false });
		def(StageObj, 'scaleMode', 'showAll'); def(StageObj, 'align', ''); def(StageObj, 'showMenu', true);

		/* Sound (event sounds from the library) */
		const SoundProto = Object.create(ObjectProto);
		fn(SoundProto, 'attachSound', function (name) {
			const movie = avm.host.movie;
			const id = movie && movie.data.symbols ? movie.data.symbols[str(name)] : undefined;
			hidden(this, '_soundId', id);
		});
		fn(SoundProto, 'start', function (offset, loops) { if (this._soundId !== undefined && avm.host.playSound) avm.host.playSound(this._soundId, avm.toInt(loops)); });
		fn(SoundProto, 'stop', function () { if (avm.host.stopSounds) avm.host.stopSounds(); });
		fn(SoundProto, 'setVolume', function () {});
		fn(SoundProto, 'getVolume', function () { return 100; });
		fn(SoundProto, 'setPan', function () {});
		const SoundCtor = native(function () { return undefined; }, () => Object.create(SoundProto));
		SoundCtor.prototype = SoundProto;

		/* System */
		const SystemObj = this.newObject();
		const caps = this.newObject();
		Object.assign(caps, { version: 'WIN 10,0,0,0', os: 'Windows', playerType: 'PlugIn', language: 'en', hasAudio: true, screenResolutionX: 1920, screenResolutionY: 1080 });
		def(SystemObj, 'capabilities', caps);
		const security = this.newObject();
		fn(security, 'allowDomain', function () {}); fn(security, 'allowInsecureDomain', function () {});
		def(SystemObj, 'security', security);
		def(SystemObj, 'useCodepage', false);

		/* timers */
		const startTimer = (repeat, args) => {
			let fnv, thisObj = undefined, ms, extra;
			if (typeof args[0] === 'function') { fnv = args[0]; ms = num(args[1]); extra = args.slice(2); }
			else if (avm.isObject(args[0]) || avm.isDisplay(args[0])) { thisObj = args[0]; fnv = str(args[1]); ms = num(args[2]); extra = args.slice(3); }
			else return undefined;
			const id = (avm._timerId = (avm._timerId || 0) + 1);
			const run = () => {
				const f = typeof fnv === 'function' ? fnv : avm.getMember(thisObj, fnv);
				avm.callback(f, thisObj, extra);
				if (!repeat) avm.timers.delete(id);
				const Fl = F();
				if (Fl && Fl._internal && Fl._internal.drainActions) Fl._internal.drainActions();
			};
			if (args[typeof args[0] === "function" ? 1 : 2] === undefined) return undefined;
			const delay = Math.max(10, isNaN(ms) ? 0 : ms);
			avm.timers.set(id, repeat ? setInterval(run, delay) : setTimeout(run, delay));
			return id;
		};
		const stopTimer = (id) => { const t = avm.timers.get(avm.toInt(id)); if (t !== undefined) { clearInterval(t); clearTimeout(t); avm.timers.delete(avm.toInt(id)); } };

		/* the global object */
		const G = this.global = this.newObject();
		const ctors = this.globalCtors = { Object: ObjectCtor, Array: ArrayCtor, String: StringCtor, Number: NumberCtor, Boolean: BooleanCtor,
			Function: FunctionCtor, Date: DateCtor, Error: ErrorCtor, MovieClip: MovieClipCtor, Button: ButtonCtor, TextField: TextFieldCtor,
			TextFormat: TextFormatCtor, Color: ColorCtor, Sound: SoundCtor };
		for (const k in ctors) def(G, k, ctors[k]);
		this.globalObjs = { Math: MathObj, Key: KeyObj, Mouse: MouseObj, Stage: StageObj, AsBroadcaster: BroadcasterObj, System: SystemObj };
		for (const k in this.globalObjs) def(G, k, this.globalObjs[k]);
		def(G, 'NaN', NaN);
		def(G, 'Infinity', Infinity);
		fn(G, 'escape', function (s) {
			if (s === undefined) return undefined;
			s = str(s);
			const z = s.indexOf('\0'); if (z >= 0) s = s.slice(0, z);
			let out = '';
			for (const b of (utf8 ? new TextEncoder().encode(s) : Array.from(s, ch => ch.charCodeAt(0) & 255))) {
				const ch = String.fromCharCode(b);
				out += /[A-Za-z0-9]/.test(ch) ? ch : '%' + (b < 16 ? '0' : '') + b.toString(16).toUpperCase();
			}
			return out;
		});
		fn(G, 'unescape', function (s) {
			if (s === undefined) return undefined;
			s = str(s);
			const bytes = [];
			for (let i = 0; i < s.length; ++i) {
				if (s[i] === '%' && /^[0-9a-fA-F]{2}$/.test(s.substr(i + 1, 2))) { bytes.push(parseInt(s.substr(i + 1, 2), 16)); i += 2; }
				else if (s[i] === '+') bytes.push(32);
				else for (const b of new TextEncoder().encode(s[i])) bytes.push(b);
			}
			try { return new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(bytes)); }
			catch (e) { return String.fromCharCode(...bytes); }
		});
		fn(G, 'parseInt', function (s, radix) {
			s = str(s).replace(/^[\s\0]+/, '');
			let sign = 1;
			if (s[0] === '-' || s[0] === '+') { if (s[0] === '-') sign = -1; s = s.slice(1); }
			let r = radix === undefined ? 0 : avm.toInt(radix);
			if (r === 0) {
				if (/^0x/i.test(s)) { r = 16; s = s.slice(2); }
				else if (/^0[0-7]+$/.test(s)) r = 8;
				else r = 10;
			} else if (r === 16 && /^0x/i.test(s)) s = s.slice(2);
			if (r < 2 || r > 36) return NaN;
			const n = parseInt(s, r);
			return isNaN(n) ? NaN : sign * n;
		});
		fn(G, 'parseFloat', function (s) { return parseFloat(str(s)); });
		fn(G, 'isNaN', function (v) { return isNaN(num(v)); });
		fn(G, 'isFinite', function (v) { return isFinite(num(v)); });
		fn(G, 'setInterval', function (...a) { return startTimer(true, a); });
		fn(G, 'clearInterval', function (id) { stopTimer(id); });
		fn(G, 'setTimeout', function (...a) { return startTimer(false, a); });
		fn(G, 'clearTimeout', function (id) { stopTimer(id); });
		fn(G, 'updateAfterEvent', function () {});
		fn(G, 'getVersion', function () { return 'WIN 10,0,0,0'; });
		fn(G, 'trace', function (v) { avm.trace(v); });
		fn(G, 'ASSetPropFlags', function (obj, props, set, clear) {
			if (avm.isDisplay(obj)) obj = avm.varsOf(obj);
			if (!avm.isObject(obj)) return;
			const names = props === null ? Object.getOwnPropertyNames(obj) : Array.isArray(props) ? Array.from(props).map(str) : str(props).split(',');
			const s = avm.toInt(set), cl = avm.toInt(clear);
			for (const n of names) {
				const d = Object.getOwnPropertyDescriptor(obj, n);
				if (!d) continue;
				const nd = { configurable: true };
				if (s & 1) nd.enumerable = false; else if (cl & 1) nd.enumerable = true;
				if ('value' in d && (s & 4)) nd.writable = false; else if ('value' in d && (cl & 4)) nd.writable = true;
				try { Object.defineProperty(obj, n, nd); } catch (e) { /* ignore */ }
			}
		});
		fn(G, 'ASnative', function () { return undefined; });
		fn(G, 'fscommand', function () {});

		/* flash.geom / flash.filters map straight onto the Flanvas classes */
		const pkg = () => {
			const Fl = F();
			if (!Fl) return avm.newObject();
			const wrap = (cls) => native(function () { return undefined; }, (args) => new cls(...args));
			const flash = avm.newObject(), geom = avm.newObject(), filters = avm.newObject();
			for (const k of ['Point', 'Rectangle', 'Matrix', 'ColorTransform']) def(geom, k, wrap(Fl[k]));
			for (const k of ['DropShadowFilter', 'GlowFilter', 'BlurFilter', 'ColorMatrixFilter']) def(filters, k, wrap(Fl[k]));
			def(flash, 'geom', geom); def(flash, 'filters', filters);
			return flash;
		};
		let flashPkg = null;
		Object.defineProperty(G, 'flash', { get() { return flashPkg || (flashPkg = pkg()); }, set(v) { flashPkg = v; }, enumerable: false, configurable: true });
	}

	gradientMatrix(m) {
		const F = globalThis.flanvas;
		if (!this.isObject(m)) return null;
		if (m instanceof F.Matrix) return m;
		if (this.toStr(m.matrixType) === 'box') return new F.Matrix().createGradientBox(this.toNum(m.w), this.toNum(m.h), this.toNum(m.r), this.toNum(m.x), this.toNum(m.y));
		// {a, b, d, e, g, h}: a 3x3 matrix that maps a unit gradient square (-0.5..0.5); Flanvas
		// gradients are defined on a 1638.4 px square
		const k = 1 / 1638.4;
		return new F.Matrix(this.toNum(m.a) * k, this.toNum(m.b) * k, this.toNum(m.d) * k, this.toNum(m.e) * k, this.toNum(m.g), this.toNum(m.h));
	}

	toFlanvasFormat(o, base) {
		const F = globalThis.flanvas;
		const f = base ? Object.assign(new F.TextFormat(), base) : new F.TextFormat();
		const pick = (k, conv) => { const v = this.getMember(o, k); if (v !== null && v !== undefined) f[k] = conv ? conv(v) : v; };
		pick('font', (v) => this.toStr(v)); pick('size', (v) => this.toNum(v)); pick('color', (v) => this.toInt(v));
		pick('bold', (v) => this.toBool(v)); pick('italic', (v) => this.toBool(v)); pick('underline', (v) => this.toBool(v));
		pick('align', (v) => this.toStr(v)); pick('leftMargin', (v) => this.toNum(v)); pick('rightMargin', (v) => this.toNum(v));
		pick('indent', (v) => this.toNum(v)); pick('leading', (v) => this.toNum(v)); pick('url', (v) => this.toStr(v));
		return f;
	}

	fromFlanvasFormat(f) {
		const o = this.newObject();
		for (const k of ['font', 'size', 'color', 'bold', 'italic', 'underline', 'url', 'target', 'align', 'leftMargin', 'rightMargin', 'indent', 'leading', 'blockIndent', 'bullet', 'kerning', 'letterSpacing', 'tabStops']) {
			o[k] = f && f[k] !== undefined ? f[k] : null;
		}
		return o;
	}
}

return { AVM1, AS2Throw };
});
