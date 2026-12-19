'use strict';
const test = require('node:test');
const assert = require('node:assert');

require('../src/flanvas.js');
globalThis.FlanvasSWF = require('../src/swf/parser.js');
require('../src/swf/player.js');
require('../src/control.js');
const F = globalThis.flanvas;

// A main timeline with labels "start" and "end" and a script that emits an event on frame 3,
// holding a 4-frame sprite named "spinner" that contains a 2-frame sprite named "dot".
function movieData() {
	const place = (depth, id, name, x = 0) => ({ op: 'place', depth, move: false, id, matrix: [1, 0, 0, 1, x, 0], name });
	return {
		format: 'flanvas-swf', formatVersion: 1, swfVersion: 8, x: 0, y: 0, width: 200, height: 100,
		frameRate: 24, frameCount: 4, backgroundColor: null, as3: false, symbols: {}, warnings: [],
		characters: {
			dot: { type: 'sprite', frameCount: 2, frames: [{ ops: [] }, { ops: [] }] },
			spin: { type: 'sprite', frameCount: 4, frames: [{ ops: [place(1, 'dot', 'dot', 5)] }, { ops: [] }, { ops: [] }, { ops: [] }] }
		},
		timeline: { frames: [
			{ ops: [place(1, 'spin', 'spinner', 50)], label: 'start' },
			{ ops: [] },
			{ ops: [], actions: [['js', "movie.emit('reached', {frame: this.currentFrame, label: 'end'});"]] },
			{ ops: [], label: 'end', actions: [['js', 'this.stop();']] }
		] }
	};
}

function load() {
	const movie = new F.swf.SWFMovie(movieData());
	movie.scripts = true;
	F.stage.removeChildren();
	const root = movie.createRoot();
	F.stage.addChild(root);
	F._internal.drainActions();
	return { movie, root, c: F.control({ movie, root }) };
}

test('control: timeline commands on the root and on instances by path', () => {
	const { root, c } = load();
	c.gotoAndStop('end');
	assert.strictEqual(root.currentFrame, 4);
	c.gotoAndPlay('start');
	assert.strictEqual(root.currentFrame, 1);
	c.stop('spinner');
	const spinner = root.getChildByName('spinner');
	const at = spinner.currentFrame;
	F.stage._tick();
	assert.strictEqual(spinner.currentFrame, at);
	c.gotoAndStop(3, 'spinner');
	assert.strictEqual(spinner.currentFrame, 3);
	c.gotoAndStop(2, 'spinner.dot');
	assert.strictEqual(c.get('spinner.dot', 'currentFrame'), 2);
	assert.throws(() => c.stop('nope'), /No instance named "nope"/);
});

test('control: get, set, call and info', () => {
	const { c } = load();
	c.set('spinner', { x: 120, alpha: 0.5 });
	c.set('spinner', 'y', 7);
	assert.deepStrictEqual([c.get('spinner', 'x'), c.get('spinner', 'y'), c.get('spinner', 'alpha')], [120, 7, 0.5]);
	assert.strictEqual(c.call('spinner', 'getChildByName', 'dot').name, 'dot');
	const info = c.info();
	assert.deepStrictEqual(info.children, ['spinner']);
	assert.deepStrictEqual(info.labels.map(l => l.name), ['start', 'end']);
	assert.strictEqual(info.width, 200);
	assert.strictEqual(c.info('spinner').totalFrames, 4);
});

test('control: frame scripts emit events to the host', () => {
	const { c } = load();
	const got = [], all = [];
	c.on('reached', (data) => got.push(data));
	c.on('*', (name) => all.push(name));
	for (let i = 0; i < 4; ++i) F.stage._tick();
	assert.deepStrictEqual(got, [{ frame: 3, label: 'end' }]);
	assert.deepStrictEqual(all, ['reached']);
});

test('bridge: JSON commands in, ready and event messages out', () => {
	const { c } = load();
	const sent = [];
	const api = F.bridge(c, { send: (m) => sent.push(m) });
	assert.strictEqual(sent[0].type, 'ready');
	assert.strictEqual(sent[0].info.width, 200);
	assert.deepStrictEqual(JSON.parse(api.call('gotoAndStop', ['end'])), { ok: true, value: null });
	assert.deepStrictEqual(JSON.parse(api.call('get', '["", "currentFrame"]')), { ok: true, value: 4 });
	assert.strictEqual(JSON.parse(api.call('set', ['spinner', { visible: false }])).ok, true);
	assert.strictEqual(c.get('spinner', 'visible'), false);
	const bad = JSON.parse(api.call('fly', []));
	assert.strictEqual(bad.ok, false);
	assert.match(bad.error, /Unknown command/);
	c.gotoAndPlay('start');
	for (let i = 0; i < 4; ++i) F.stage._tick();
	assert.deepStrictEqual(sent.filter(m => m.type === 'event'), [{ type: 'event', name: 'reached', data: { frame: 3, label: 'end' } }]);
	delete globalThis.flanvasBridge;
});

test('control: an event sent before the host listened reaches its first listener', async () => {
	const data = movieData();
	data.timeline.frames[0].actions = [['js', "movie.emit('hello', {at: 1});"]];
	const movie = new F.swf.SWFMovie(data);
	movie.scripts = true;
	F.stage.removeChildren();
	const root = movie.createRoot();
	F.stage.addChild(root);
	F._internal.drainActions();
	const got = [];
	movie.on('*', (name, d) => got.push([name, d]));
	await Promise.resolve();
	assert.deepStrictEqual(got, [['hello', { at: 1 }]]);
	movie.on('*', () => got.push('again'));
	await Promise.resolve();
	assert.strictEqual(got.length, 1, 'delivered once');
});
