/**
 * Builds examples/swf/as2-demo.swf: a Flash 8 movie whose only content is ActionScript 2
 * bytecode. It draws balls with the drawing API, moves them in onEnterFrame and lets you
 * drag them (onPress/onRelease, startDrag), which exercises the AVM1 interpreter.
 *
 *   node examples/swf/make-as2-demo.js
 *
 * The bytecode is written by hand with the small assembler below; it does what this
 * ActionScript would do:
 *
 *   var move = function () {
 *     if (this.held) return;
 *     this._x += this.vx; this._y += this.vy;
 *     if (this._x < r || this._x > W - r) this.vx = -this.vx;
 *     if (this._y < r || this._y > H - r) this.vy = -this.vy;
 *   };
 *   for each ball: mc = createEmptyMovieClip(...); draw a circle; mc.onEnterFrame = move;
 *     mc.onPress = function () { this.held = true; this.startDrag(); };
 *     mc.onRelease = mc.onReleaseOutside = function () { this.held = false; this.stopDrag(); };
 */
'use strict';
const fs = require('fs');
const path = require('path');
const W = require('../../tests/swf-writer.js');

/* --- assembler --- */
const u16 = (n) => [n & 255, (n >> 8) & 255];
const str = (s) => [...Buffer.from(s, 'utf8'), 0];
function push(...vals) {
	const body = [];
	for (const v of vals) {
		if (typeof v === 'string') body.push(0, ...str(v));
		else if (v === undefined) body.push(3);
		else if (typeof v === 'boolean') body.push(5, v ? 1 : 0);
		else if (Number.isInteger(v)) { const b = Buffer.alloc(4); b.writeInt32LE(v); body.push(7, ...b); }
		else { const b = Buffer.alloc(8); b.writeDoubleLE(v); body.push(6, ...b.subarray(4), ...b.subarray(0, 4)); }
	}
	return [0x96, ...u16(body.length), ...body];
}
const op = { add2: 0x47, sub: 0x0b, getVar: 0x1c, setVar: 0x1d, getMember: 0x4e, setMember: 0x4f, callMethod: 0x52,
	pop: 0x17, ret: 0x3e, less2: 0x48, greater: 0x67, or: 0x11, not: 0x12, negate: 0x0b, defineLocal: 0x3c };
/** Code with labels: items are bytes, {label} or {jumpIf: label} / {jump: label}. */
function assemble(items) {
	const sizes = items.map(it => (typeof it === 'number' ? 1 : it.label !== undefined ? 0 : 5));
	const at = {}; let pc = 0;
	items.forEach((it, i) => { if (it.label !== undefined) at[it.label] = pc; pc += sizes[i]; });
	const out = []; pc = 0;
	items.forEach((it, i) => {
		pc += sizes[i];
		if (typeof it === 'number') out.push(it);
		else if (it.jumpIf !== undefined || it.jump !== undefined) {
			const off = at[it.jumpIf !== undefined ? it.jumpIf : it.jump] - pc;
			out.push(it.jumpIf !== undefined ? 0x9d : 0x99, 2, 0, ...u16(off & 0xffff));
		}
	});
	return out;
}
function fn(params, body) {
	const head = [...str(''), ...u16(params.length), ...params.flatMap(str), ...u16(body.length)];
	return [0x9b, ...u16(head.length), ...head, ...body];
}
const getThis = (prop) => [...push('this'), op.getVar, ...push(prop), op.getMember];
const setThis = (prop, valueCode) => [...push('this'), op.getVar, ...push(prop), ...valueCode, op.setMember];
const call = (objCode, method, args) => [...push(...[...args].reverse(), args.length), ...objCode, ...push(method), op.callMethod, op.pop];
const mc = [...push('mc'), op.getVar];

const WIDTH = 480, HEIGHT = 320, R = 22;

const bounce = (pos, vel, max) => [
	...getThis(pos), ...push(R), op.less2,
	...getThis(pos), ...push(max - R), op.greater, op.or, op.not,
	{ jumpIf: 'skip' + pos },
	...setThis(vel, [...push(0), ...getThis(vel), op.sub]),
	{ label: 'skip' + pos }
];
const move = fn([], assemble([
	...getThis('held'), op.not, op.not, { jumpIf: 'done' },
	...setThis('_x', [...getThis('_x'), ...getThis('vx'), op.add2]),
	...setThis('_y', [...getThis('_y'), ...getThis('vy'), op.add2]),
	...bounce('_x', 'vx', WIDTH), ...bounce('_y', 'vy', HEIGHT),
	{ label: 'done' }
]));
const press = fn([], [...setThis('held', push(true)), ...call(push('this').concat(op.getVar), 'startDrag', [])]);
const release = fn([], [...setThis('held', push(false)), ...call(push('this').concat(op.getVar), 'stopDrag', [])]);

const code = [
	...push('move'), ...move, op.defineLocal,
	...push('press'), ...press, op.defineLocal,
	...push('release'), ...release, op.defineLocal
];
const colors = [0xe74c3c, 0xf39c12, 0xf1c40f, 0x2ecc71, 0x1abc9c, 0x3498db, 0x9b59b6, 0xe84393];
colors.forEach((color, i) => {
	code.push(...push('mc', i + 1, 'ball' + i, 2, '_root'), op.getVar, ...push('createEmptyMovieClip'), op.callMethod, op.setVar);
	code.push(...call(mc, 'lineStyle', [3, 0x222222, 60]));
	code.push(...call(mc, 'beginFill', [color, 85]));
	// a circle from 8 quadratic curves
	code.push(...call(mc, 'moveTo', [R, 0]));
	for (let s = 0; s < 8; ++s) {
		const a0 = s * Math.PI / 4, a1 = (s + 1) * Math.PI / 4, am = (a0 + a1) / 2, rc = R / Math.cos(Math.PI / 8);
		code.push(...call(mc, 'curveTo', [+(rc * Math.cos(am)).toFixed(3), +(rc * Math.sin(am)).toFixed(3), +(R * Math.cos(a1)).toFixed(3), +(R * Math.sin(a1)).toFixed(3)]));
	}
	code.push(...call(mc, 'endFill', []));
	const set = (prop, v) => code.push(...mc, ...push(prop), ...(Array.isArray(v) ? v : push(v)), op.setMember);
	set('_x', 60 + i * 50);
	set('_y', 60 + (i % 3) * 70);
	set('vx', [2, -3, 4, -2, 3, -4, 2.5, -3.5][i]);
	set('vy', [3, 2, -3, -4, 2.5, 3, -2, 4][i]);
	set('onEnterFrame', [...push('move'), op.getVar]);
	set('onPress', [...push('press'), op.getVar]);
	set('onRelease', [...push('release'), op.getVar]);
	set('onReleaseOutside', [...push('release'), op.getVar]);
});
// a text field made by script
code.push(...push(24, WIDTH - 20, HEIGHT - 30, 10, 100, 'caption', 6, '_root'), op.getVar, ...push('createTextField'), op.callMethod, op.pop);
code.push(...push('caption'), op.getVar, ...push('text', 'ActionScript 2 bytecode, run by Flanvas. Drag the balls.'), op.setMember);

const swf = W.swf({ width: WIDTH, height: HEIGHT, fps: 30, frames: 1, version: 8,
	tags: [W.background(250, 248, 240), W.doAction(code), W.showFrame()] });
const out = path.join(__dirname, 'as2-demo.swf');
fs.writeFileSync(out, swf);
console.log('wrote ' + out + ' (' + swf.length + ' bytes)');
