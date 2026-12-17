'use strict';
const test = require('node:test');
const assert = require('node:assert');
const W = require('./swf-writer.js');

require('../src/flanvas.js');
globalThis.FlanvasSWF = require('../src/swf/parser.js');
globalThis.FlanvasAVM1 = require('../src/swf/avm1.js');
require('../src/swf/player.js');
const F = globalThis.flanvas;
F.stage.render = () => {};

/* --- a tiny AVM1 assembler --- */

const u16 = (n) => [n & 255, (n >> 8) & 255];
const str = (s) => [...Buffer.from(s, 'utf8'), 0];
function push(...vals) {
	const body = [];
	for (const v of vals) {
		if (typeof v === 'string') body.push(0, ...str(v));
		else if (v === null) body.push(2);
		else if (v === undefined) body.push(3);
		else if (typeof v === 'boolean') body.push(5, v ? 1 : 0);
		else if (Number.isInteger(v)) { const b = Buffer.alloc(4); b.writeInt32LE(v); body.push(7, ...b); }
		else { const b = Buffer.alloc(8); b.writeDoubleLE(v); body.push(6, ...b.subarray(4), ...b.subarray(0, 4)); }
	}
	return [0x96, ...u16(body.length), ...body];
}
const OP = {
	add2: [0x47], trace: [0x26], getVariable: [0x1c], setVariable: [0x1d], getMember: [0x4e], setMember: [0x4f],
	callFunction: [0x3d], callMethod: [0x52], typeOf: [0x44], initObject: [0x43], defineLocal: [0x3c], pop: [0x17],
	ret: [0x3e], newObject: [0x40], stop: [0x07], equals2: [0x49], not: [0x12]
};
function defineFunction(name, params, body) {
	const head = [...str(name), ...u16(params.length), ...params.flatMap(str), ...u16(body.length)];
	return [0x9b, ...u16(head.length), ...head, ...body];
}
const ifJump = (offset) => [0x9d, 2, 0, ...u16(offset & 0xffff)];

async function run(code, { frames = 1, ticks = 1, tags = [] } = {}) {
	const bytes = W.swf({ version: 8, frames, tags: [...tags, W.doAction(code), W.showFrame(), ...Array.from({ length: frames - 1 }, () => W.showFrame())] });
	const data = await FlanvasSWF.parse(bytes);
	const movie = new F.swf.SWFMovie(data);
	const out = [];
	movie.avm.onTrace = (s) => out.push(s);
	F.stage.removeChildren();
	const root = movie.createRoot();
	F.stage.addChild(root);
	F._internal.drainActions();
	for (let i = 1; i < ticks; ++i) F.stage._tick();
	movie.dispose();
	F.stage.removeChildren();
	return out;
}

test('frame scripts run: arithmetic, strings and variables', async () => {
	const out = await run([
		...push('x', 1, 2.5), ...OP.add2, ...OP.setVariable,           // x = 1 + 2.5
		...push('x'), ...OP.getVariable, ...OP.trace,                 // trace(x)
		...push('s', 'a'), ...OP.setVariable,
		...push('s'), ...OP.getVariable, ...push(7), ...OP.add2, ...OP.trace, // trace(s + 7)
		...push(undefined), ...OP.trace,                              // trace(undefined) in SWF 8
		...push(0.1, 0.2), ...OP.add2, ...OP.trace                    // 15 significant digits
	]);
	assert.deepStrictEqual(out, ['3.5', 'a7', 'undefined', '0.3']);
});

test('functions, closures and objects', async () => {
	// function add(a, b) { return a + b; } trace(add(2, 3));
	const body = [...push('a'), ...OP.getVariable, ...push('b'), ...OP.getVariable, ...OP.add2, ...OP.ret];
	const out = await run([
		...defineFunction('add', ['a', 'b'], body),
		...push(3, 2, 2, 'add'), ...OP.callFunction, ...OP.trace,
		// o = {n: 'hi'}; trace(o.n);
		...push('o', 'n', 'hi', 1), ...OP.initObject, ...OP.setVariable,
		...push('o'), ...OP.getVariable, ...push('n'), ...OP.getMember, ...OP.trace,
		// trace(typeof add)
		...push('add'), ...OP.getVariable, ...OP.typeOf, ...OP.trace
	]);
	assert.deepStrictEqual(out, ['5', 'hi', 'function']);
});

test('scripts cannot reach the page: no Function constructor, no Object.prototype', async () => {
	const out = await run([
		...defineFunction('f', [], []),
		// trace(typeof f.constructor)
		...push('f'), ...OP.getVariable, ...push('constructor'), ...OP.getMember, ...OP.typeOf, ...OP.trace,
		// trace(typeof f.__proto__.__proto__.constructor)
		...push('f'), ...OP.getVariable, ...push('__proto__'), ...OP.getMember, ...push('__proto__'), ...OP.getMember,
		...push('constructor'), ...OP.getMember, ...OP.typeOf, ...OP.trace,
		// o = {}; trace(typeof o.__proto__.__proto__)
		...push('o', 0), ...OP.initObject, ...OP.setVariable,
		...push('o'), ...OP.getVariable, ...push('__proto__'), ...OP.getMember, ...push('__proto__'), ...OP.getMember, ...OP.typeOf, ...OP.trace,
		// "".constructor.constructor("...") must not compile JavaScript
		...push('code', 'globalThis.__avm1_escape = 1'), ...OP.setVariable,
		...push('code'), ...OP.getVariable, ...push(1, ''), ...push('constructor'), ...OP.getMember, ...push('constructor'), ...OP.callMethod, ...OP.typeOf, ...OP.trace
	]);
	assert.deepStrictEqual(out, ['undefined', 'undefined', 'undefined', 'undefined']);
	assert.strictEqual(globalThis.__avm1_escape, undefined);
	assert.strictEqual(Object.prototype.hasOwnProperty.call(Object.prototype, 'n'), false);
});

test('timeline control from script: stop() and gotoAndStop', async () => {
	// frame 1: stop(); _root.gotoAndStop(3) via a method call; trace(_currentframe)
	const out = await run([
		...OP.stop,
		...push(3, 1, '_root'), ...OP.getVariable, ...push('gotoAndStop'), ...OP.callMethod, ...OP.pop,
		...push('_root'), ...OP.getVariable, ...push('_currentframe'), ...OP.getMember, ...OP.trace
	], { frames: 4, ticks: 3 });
	assert.deepStrictEqual(out, ['3']);
});

test('createEmptyMovieClip, the drawing API and onEnterFrame', async () => {
	const out = await run([
		// mc = _root.createEmptyMovieClip('box', 1)
		...push('mc', 1, 'box', 2, '_root'), ...OP.getVariable, ...push('createEmptyMovieClip'), ...OP.callMethod, ...OP.setVariable,
		// mc.beginFill(0xff0000); mc.lineTo(10, 0) ... endFill()
		...push(0xff0000, 1, 'mc'), ...OP.getVariable, ...push('beginFill'), ...OP.callMethod, ...OP.pop,
		...push(0, 10, 2, 'mc'), ...OP.getVariable, ...push('lineTo'), ...OP.callMethod, ...OP.pop,
		...push(10, 10, 2, 'mc'), ...OP.getVariable, ...push('lineTo'), ...OP.callMethod, ...OP.pop,
		...push(0, 'mc'), ...OP.getVariable, ...push('endFill'), ...OP.callMethod, ...OP.pop,
		// mc.onEnterFrame = function () { trace(this._name); }
		...push('mc'), ...OP.getVariable, ...push('onEnterFrame'),
		...defineFunction('', [], [...push('this'), ...OP.getVariable, ...push('_name'), ...OP.getMember, ...OP.trace]),
		...OP.setMember,
		// trace(mc._width); trace(mc)
		...push('mc'), ...OP.getVariable, ...push('_width'), ...OP.getMember, ...OP.trace,
		...push('mc'), ...OP.getVariable, ...OP.trace,
		...OP.stop
	], { ticks: 3 });
	assert.deepStrictEqual(out, ['10', '_level0.box', 'box', 'box']);
});

test('scripts survive the converter format (serialize, then JSON, then revive)', async () => {
	const bytes = W.swf({ version: 8, tags: [W.doAction([...push('converted'), ...OP.trace]), W.showFrame()] });
	const json = FlanvasSWF.serialize(await FlanvasSWF.parse(bytes));
	assert.ok(!json.includes('"Buffer"'));
	const movie = new F.swf.SWFMovie(FlanvasSWF.revive(JSON.parse(json)));
	const out = [];
	movie.avm.onTrace = (s) => out.push(s);
	F.stage.removeChildren();
	F.stage.addChild(movie.createRoot());
	F._internal.drainActions();
	movie.dispose();
	F.stage.removeChildren();
	assert.deepStrictEqual(out, ['converted']);
});
