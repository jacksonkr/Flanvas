'use strict';
const test = require('node:test');
const assert = require('node:assert');
const W = require('./swf-writer.js');

// The runtime is written for browsers but its timeline logic runs in Node.
require('../src/flanvas.js');
const SWF = require('../src/swf/parser.js');
globalThis.FlanvasSWF = SWF;
require('../src/swf/player.js');
const F = globalThis.flanvas;

function animation(compress) {
	// frame 1: square at depth 1; frame 2: moved, frame label "two";
	// frame 3: removed + stop(); a sprite with 2 frames at depth 2 throughout
	return W.swf({
		width: 320, height: 240, fps: 12, frames: 3, compress,
		tags: [
			W.background(255, 0, 0),
			W.defineSquare(1, 400, [0, 128, 255]),
			W.defineSprite(2, 2, [W.placeObject2(1, 1, 0, 0, null), W.showFrame(), W.placeObject2(1, null, 200, 0, null, true), W.showFrame()]),
			W.placeObject2(1, 1, 100, 200, 'box'),
			W.placeObject2(2, 2, 0, 0, 'spr'),
			W.showFrame(),
			W.frameLabel('two'),
			W.placeObject2(1, null, 300, 200, null, true),
			W.showFrame(),
			W.removeObject2(1),
			W.doAction([0x07]),
			W.showFrame()
		]
	});
}

test('parses header, background and characters', async () => {
	const m = await SWF.parse(animation(false));
	assert.strictEqual(m.width, 320);
	assert.strictEqual(m.height, 240);
	assert.strictEqual(m.frameRate, 12);
	assert.deepStrictEqual(m.backgroundColor, [255, 0, 0, 1]);
	assert.strictEqual(m.timeline.frames.length, 3);
	assert.strictEqual(m.characters[1].type, 'shape');
	assert.strictEqual(m.characters[2].type, 'sprite');
	assert.strictEqual(m.characters[2].frames.length, 2);
	assert.deepStrictEqual(m.warnings, []);
});

test('compressed (CWS) files parse the same', async () => {
	const a = await SWF.parse(animation(false));
	const b = await SWF.parse(animation(true));
	assert.strictEqual(SWF.serialize(a), SWF.serialize(b));
});

test('shape edges are joined into one closed contour with a curve', async () => {
	const m = await SWF.parse(animation(false));
	const paths = m.characters[1].paths;
	assert.strictEqual(paths.length, 1);
	assert.deepStrictEqual(paths[0].fill, { type: 'solid', r: 0, g: 128, b: 255, a: 1 });
	assert.strictEqual(paths[0].d, 'M0 0L20 0L20 20Q10 25 0 20L0 0Z');
	assert.deepStrictEqual(m.characters[1].bounds, { x: 0, y: 0, width: 20, height: 20 });
});

test('fill0 edges are reversed so both sides of an edge build closed shapes', () => {
	const recs = [
		{ s: 1, f0: 1, f1: 2 },
		{ x1: 0, y1: 0, x2: 200, y2: 0 }, { x1: 200, y1: 0, x2: 200, y2: 200 },
		{ x1: 200, y1: 200, x2: 0, y2: 200 }, { x1: 0, y1: 200, x2: 0, y2: 0 }
	];
	const fills = [{ type: 'solid', r: 1, g: 0, b: 0, a: 1 }, { type: 'solid', r: 2, g: 0, b: 0, a: 1 }];
	const out = SWF.buildShape(recs, fills, []);
	assert.strictEqual(out.length, 2);
	assert.strictEqual(out[0].d, 'M10 0L0 0L0 10L10 10L10 0Z');
	assert.strictEqual(out[1].d, 'M0 0L10 0L10 10L0 10L0 0Z');
});

test('frame labels, placement ops and actions', async () => {
	const m = await SWF.parse(animation(false));
	const [f1, f2, f3] = m.timeline.frames;
	assert.deepStrictEqual(f1.ops.map(o => [o.op, o.depth, o.id, o.name]), [['place', 1, 1, 'box'], ['place', 2, 2, 'spr']]);
	assert.deepStrictEqual(f1.ops[0].matrix, [1, 0, 0, 1, 5, 10]);
	assert.strictEqual(f2.label, 'two');
	assert.strictEqual(f2.ops[0].move, true);
	assert.deepStrictEqual(f3.ops, [{ op: 'remove', depth: 1 }]);
	assert.deepStrictEqual(f3.actions, [['stop']]);
});

test('serialize/revive round-trips binary data', async () => {
	const pixels = [255, 255, 0, 0, 128, 64, 0, 0, 0, 0, 0, 0, 255, 0, 0, 255];
	const m = await SWF.parse(W.swf({ tags: [W.defineLossless2(5, 2, 2, pixels)] }));
	const bmp = m.characters[5];
	assert.strictEqual(bmp.width, 2);
	// premultiplied ARGB is converted to straight RGBA
	assert.deepStrictEqual(Array.from(bmp.rgba), [255, 0, 0, 255, 128, 0, 0, 128, 0, 0, 0, 0, 0, 0, 255, 255]);
	const back = SWF.revive(JSON.parse(SWF.serialize(m)));
	assert.ok(back.characters[5].rgba instanceof Uint8Array);
	assert.deepStrictEqual(Array.from(back.characters[5].rgba), Array.from(bmp.rgba));
});

test('rejects files that are not SWF', async () => {
	await assert.rejects(SWF.parse(Buffer.from('GIF89a........')), /Not a SWF/);
});

test('player builds the display list and follows the timeline', async () => {
	const movie = new F.swf.SWFMovie(await SWF.parse(animation(false)));
	const root = movie.createRoot();
	F.stage.addChild(root);
	try {
		assert.strictEqual(root.totalFrames, 3);
		assert.strictEqual(root.currentFrame, 1);
		assert.strictEqual(root.numChildren, 2);
		assert.ok(root.box instanceof F.Shape);
		assert.strictEqual(root.box.x, 5);
		assert.ok(root.spr instanceof F.MovieClip);
		assert.strictEqual(root.spr.totalFrames, 2);

		F.stage._tick = F.stage._tick || (() => {});
		root._advance(); F._internal.drainActions();
		assert.strictEqual(root.currentFrame, 2);
		assert.strictEqual(root.currentLabel, 'two');
		assert.strictEqual(root.box.x, 15);

		root._advance(); F._internal.drainActions();
		assert.strictEqual(root.currentFrame, 3);
		assert.strictEqual(root.getChildByName('box'), null);
		assert.strictEqual(root.isPlaying, false, 'stop() action ran');

		const spr = root.spr;
		root.gotoAndStop(1);
		assert.strictEqual(root.numChildren, 2);
		assert.strictEqual(root.box.x, 5);
		assert.strictEqual(root.spr, spr, 'instances that stay on the timeline are kept when seeking back');

		root.gotoAndStop('two');
		assert.strictEqual(root.currentFrame, 2);
	} finally {
		F.stage.removeChild(root);
	}
});

test('library symbols can be created by id', async () => {
	const movie = new F.swf.SWFMovie(await SWF.parse(animation(false)));
	const s = movie.createSymbol(2);
	assert.ok(s instanceof F.MovieClip);
	assert.throws(() => movie.createSymbol(99));
});

test('JavaScript frame scripts run only when the page opts in', () => {
	const data = {
		format: 'flanvas-swf', formatVersion: 1, swfVersion: 8, x: 0, y: 0, width: 100, height: 100,
		frameRate: 24, frameCount: 2, backgroundColor: null, as3: false, characters: {}, symbols: {},
		timeline: { frames: [{ ops: [], actions: [['js', 'globalThis.__jsRan = (globalThis.__jsRan || 0) + 1; this.stop();']] }, { ops: [] }] },
		warnings: []
	};
	const run = (scripts) => {
		globalThis.__jsRan = 0;
		const movie = new flanvas.swf.SWFMovie(JSON.parse(JSON.stringify(data)));
		movie._warnOnce = () => {};
		if (scripts) movie.scripts = true;
		const root = movie.createRoot();
		flanvas.stage.addChild(root);
		flanvas._internal.drainActions();
		flanvas.stage._tick();
		flanvas.stage.removeChild(root);
		return { ran: globalThis.__jsRan, frame: root.currentFrame };
	};
	assert.deepStrictEqual(run(false), { ran: 0, frame: 2 });
	assert.deepStrictEqual(run(true), { ran: 1, frame: 1 });
});

test('frame scripts can call stop() and gotoAndPlay() bare, as in Flash', () => {
	const data = {
		format: 'flanvas-swf', formatVersion: 1, swfVersion: 8, x: 0, y: 0, width: 100, height: 100,
		frameRate: 24, frameCount: 4, backgroundColor: null, as3: false, characters: {}, symbols: {},
		timeline: { frames: [{ ops: [], actions: [['js', 'gotoAndPlay(3);']] }, { ops: [] }, { ops: [], actions: [['js', 'stop();']] }, { ops: [] }] },
		warnings: []
	};
	const movie = new flanvas.swf.SWFMovie(data);
	movie.scripts = true;
	const root = movie.createRoot();
	flanvas.stage.addChild(root);
	flanvas._internal.drainActions();
	for (let i = 0; i < 5; ++i) flanvas.stage._tick();
	flanvas.stage.removeChild(root);
	assert.strictEqual(root.currentFrame, 3);
	assert.strictEqual(root.isPlaying, false);
});
