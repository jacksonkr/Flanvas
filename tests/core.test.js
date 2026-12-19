'use strict';
const test = require('node:test');
const assert = require('node:assert');
require('../src/flanvas.js');
const F = globalThis.flanvas;

const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, (msg || '') + ' expected ' + b + ' got ' + a);

test('Matrix concat, invert and transformPoint', () => {
	const m = new F.Matrix().scale(2, 3).rotate(Math.PI / 2).translate(10, 20);
	const p = m.transformPoint(new F.Point(1, 1));
	near(p.x, 7); near(p.y, 22);
	const back = m.clone().invert().transformPoint(p);
	near(back.x, 1); near(back.y, 1);
});

test('display object transform properties round-trip through the matrix', () => {
	const s = new F.Sprite();
	s.x = 10; s.y = 5; s.scaleX = 2; s.scaleY = 0.5; s.rotation = 30;
	const m = s.transform.matrix;
	const t = new F.Sprite();
	t.transform.matrix = m;
	near(t.x, 10); near(t.y, 5); near(t.scaleX, 2); near(t.scaleY, 0.5); near(t.rotation, 30);
	s.rotation = 190;
	near(s.rotation, -170);
});

test('localToGlobal / globalToLocal through nested parents', () => {
	const a = new F.Sprite(), b = new F.Sprite(), c = new F.Sprite();
	a.x = 10; a.y = 10; b.x = 10; b.y = 10; c.x = 10; c.y = 10;
	a.addChild(b); b.addChild(c);
	const p = c.globalToLocal(new F.Point(40, 40));
	near(p.x, 10); near(p.y, 10);
	a.rotation = 90;
	const g = c.localToGlobal(new F.Point(0, 0));
	near(g.x, -10); near(g.y, 30);
});

test('graphics bounds drive width/height and setting width scales', () => {
	const s = new F.Sprite();
	s.graphics.beginFill(0xff0000);
	s.graphics.drawRect(-10, 0, 50, 20);
	s.graphics.endFill();
	assert.strictEqual(s.width, 50);
	assert.strictEqual(s.height, 20);
	s.width = 100;
	assert.strictEqual(s.scaleX, 2);
	const r = s.getBounds(s);
	assert.deepStrictEqual([r.x, r.y, r.width, r.height], [-10, 0, 50, 20]);
	const child = new F.Shape();
	child.graphics.beginFill(0);
	child.graphics.drawCircle(0, 0, 10);
	child.x = 100;
	s.addChild(child);
	assert.deepStrictEqual(s.getBounds(s).toString(), '(x=-10, y=-10, w=120, h=30)');
});

test('the canvas-style drawing API still works', () => {
	const s = new F.Sprite();
	s.graphics.fillStyle('rgba(255, 0, 0, 0.5)');
	s.graphics.drawRect(0, 0, 10, 10);
	s.graphics.fill();
	s.graphics.fillStyle('#0F0');
	s.graphics.drawRect(20, 0, 10, 10);
	s.graphics.fill();
	s.graphics.beginPath();
	s.graphics.lineStyle(1, 0x990000);
	s.graphics.moveTo(0, 0);
	s.graphics.lineTo(50, 0);
	s.graphics.stroke();
	const items = s.graphics.data;
	assert.strictEqual(items.length, 3);
	assert.deepStrictEqual(items[0].fill, { type: 'solid', r: 255, g: 0, b: 0, a: 0.5 });
	assert.deepStrictEqual(items[1].fill, { type: 'solid', r: 0, g: 255, b: 0, a: 1 });
	assert.strictEqual(items[2].fill, null);
	assert.strictEqual(items[2].line.width, 1);
});

test('colors in every supported format', () => {
	const c = F._internal.parseColor;
	assert.deepStrictEqual(c(0x336699), { r: 0x33, g: 0x66, b: 0x99, a: 1 });
	assert.deepStrictEqual(c('#f00'), { r: 255, g: 0, b: 0, a: 1 });
	assert.deepStrictEqual(c('#00FF007F'), { r: 0, g: 255, b: 0, a: 0x7f / 255 });
	assert.deepStrictEqual(c('rgb(1, 2, 3)'), { r: 1, g: 2, b: 3, a: 1 });
	assert.deepStrictEqual(c('rgba(1,2,3,0.5)'), { r: 1, g: 2, b: 3, a: 0.5 });
	assert.deepStrictEqual(c('blue'), { r: 0, g: 0, b: 255, a: 1 });
	assert.deepStrictEqual(c(0x99000099, 1, true), { r: 0x99, g: 0, b: 0, a: 0x99 / 255 });
});

test('events: capture, target, bubble and stopPropagation', () => {
	const parent = new F.Sprite(), child = new F.Sprite();
	parent.addChild(child);
	const log = [];
	parent.addEventListener('ping', (e) => log.push('capture:' + (e.eventPhase)), true);
	parent.addEventListener('ping', (e) => log.push('bubble:' + (e.currentTarget === parent)));
	child.addEventListener('ping', function (e) { log.push('target:' + (this === child) + ':' + (e.target === child)); });
	child.dispatchEvent(new F.Event('ping', true));
	assert.deepStrictEqual(log, ['capture:1', 'target:true:true', 'bubble:true']);

	log.length = 0;
	child.addEventListener('ping', (e) => e.stopPropagation());
	child.dispatchEvent(new F.Event('ping', true));
	assert.deepStrictEqual(log, ['capture:1', 'target:true:true']);

	log.length = 0;
	child.dispatchEvent(new F.Event('ping', false));
	assert.deepStrictEqual(log, ['capture:1', 'target:true:true']);
});

test('added / addedToStage / removedFromStage', () => {
	const log = [];
	const a = new F.Sprite(), b = new F.Sprite();
	a.addChild(b);
	b.addEventListener(F.Event.ADDED_TO_STAGE, () => log.push('b+stage'));
	b.addEventListener(F.Event.REMOVED_FROM_STAGE, () => log.push('b-stage'));
	a.addEventListener(F.Event.ADDED, (e) => log.push('added:' + (e.target === a)));
	F.stage.addChild(a);
	assert.strictEqual(b.stage, F.stage);
	F.stage.removeChild(a);
	assert.strictEqual(b.stage, null);
	assert.deepStrictEqual(log, ['added:true', 'b+stage', 'b-stage']);
});

test('named children are reachable from the parent', () => {
	const a = new F.Sprite(), b = new F.Sprite();
	b.name = 'kid';
	a.addChild(b);
	assert.strictEqual(a.kid, b);
	assert.strictEqual(a.getChildByName('kid'), b);
	b.name = 'renamed';
	assert.strictEqual(a.kid, undefined);
	assert.strictEqual(a.renamed, b);
	const c = new F.Sprite();
	c.name = 'x'; // must not clobber the x property
	a.addChild(c);
	assert.strictEqual(typeof a.x, 'number');
});

test('color transforms concatenate like Flash', () => {
	const parent = new F.ColorTransform(0.5, 1, 1, 1, 10, 0, 0, 0);
	const child = new F.ColorTransform(1, 1, 1, 0.5, 20, 0, 0, 0);
	const g = parent.clone().concat(child);
	// parent(child(c)) = 0.5 * (c + 20) + 10
	assert.strictEqual(g.redMultiplier, 0.5);
	assert.strictEqual(g.redOffset, 20);
	assert.strictEqual(g.alphaMultiplier, 0.5);
	const t = new F.ColorTransform();
	t.color = 0x00ff00;
	assert.strictEqual(t.color, 0x00ff00);
	assert.strictEqual(t.redMultiplier, 0);
});

test('MovieClip frame scripts and labels without a SWF', () => {
	const mc = new F.MovieClip();
	assert.strictEqual(mc.totalFrames, 1);
	assert.strictEqual(mc.currentFrame, 1);
	mc.stop();
	assert.strictEqual(mc.isPlaying, false);
});

test('Tweener moves properties with easing and fires callbacks', () => {
	const Tweener = require('../lib/caurina/transitions/Tweener.js');
	const box = new F.Sprite();
	let done = 0;
	Tweener.addTween(box, { x: 100, time: 1, transition: 'linear', onComplete() { done++; } });
	Tweener.step(0); Tweener.step(0.5);
	near(box.x, 50);
	assert.ok(Tweener.isTweening(box));
	Tweener.addTween(box, { y: 10, time: 1, delay: 1, transition: 'easeOutBounce' });
	Tweener.step(0.5);
	near(box.x, 100);
	assert.strictEqual(done, 1);
	assert.deepStrictEqual(Tweener.getTweens(box), ['y']);
	Tweener.removeTweens(box);
	assert.strictEqual(Tweener.isTweening(box), false);
});

test('preventDefault() on a stage key event cancels the browser key event', () => {
	// A minimal page: a window that records listeners and a canvas element.
	const saved = { window: globalThis.window, document: globalThis.document };
	const listeners = {};
	globalThis.window = { addEventListener: (type, fn) => { listeners[type] = fn; }, removeEventListener() {} };
	globalThis.document = { activeElement: null, body: {} };
	const canvas = {
		style: {}, width: 100, height: 100,
		getContext: () => ({}), getAttribute: () => null, hasAttribute: () => false, setAttribute() {},
		addEventListener() {}, removeEventListener() {}
	};
	try {
		const stage = new F.Stage();
		stage.canvas = canvas;
		const press = (type, keyCode) => {
			const dom = { key: 'x', keyCode, location: 0, prevented: false, preventDefault() { this.prevented = true; } };
			listeners[type](dom);
			return dom.prevented;
		};
		const seen = [];
		stage.addEventListener(F.KeyboardEvent.KEY_DOWN, (e) => { seen.push(e.keyCode); if (e.keyCode === F.Keyboard.SPACE) e.preventDefault(); });
		stage.addEventListener(F.KeyboardEvent.KEY_UP, (e) => { if (e.keyCode === F.Keyboard.SPACE) e.preventDefault(); });

		assert.strictEqual(press('keydown', F.Keyboard.SPACE), true, 'prevented key down');
		assert.strictEqual(press('keyup', F.Keyboard.SPACE), true, 'prevented key up');
		assert.strictEqual(press('keydown', F.Keyboard.A), false, 'other keys keep their default');
		assert.deepStrictEqual(seen, [F.Keyboard.SPACE, F.Keyboard.A]);

		// A prevented key is not typed into the focused input field.
		const tf = new F.TextField();
		tf.type = 'input';
		stage.addChild(tf);
		stage.focus = tf;
		tf.addEventListener(F.KeyboardEvent.KEY_DOWN, (e) => { if (e.key === 'q') e.preventDefault(); });
		const type = (key) => listeners.keydown({ key, keyCode: key.toUpperCase().charCodeAt(0), location: 0, preventDefault() {} });
		type('q'); type('a');
		assert.strictEqual(tf.text, 'a');
		stage.focus = null; // stops the caret timer
		stage.canvas = null;
	} finally {
		globalThis.window = saved.window;
		globalThis.document = saved.document;
	}
});
