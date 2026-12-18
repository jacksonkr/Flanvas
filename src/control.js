/**
 * Flanvas control API: drive a playing movie from the page, or from a native app hosting it in a
 * web view (flanvas-ios, flanvas-android).
 *
 *   const { movie, root } = await flanvas.swf.play(data, canvas, { scripts: true });
 *   const c = flanvas.control({ movie, root });
 *   c.gotoAndPlay('intro');                 // the main timeline
 *   c.stop('car.wheel1');                   // an instance, by instance names from the root
 *   c.set('car', { x: 200, alpha: 0.5 });   // properties
 *   c.get('car', 'x');
 *   c.call('star', 'play');                 // any method
 *   c.on('finished', data => ...);          // a frame script called movie.emit('finished', data)
 *
 * flanvas.bridge(controller) also exposes it to a native app: the app calls
 * flanvasBridge.call(command, argsArray), which returns a JSON string {ok, value} or {ok: false, error},
 * and receives {type: 'ready' | 'event' | 'error', ...} messages through
 *   iOS      window.webkit.messageHandlers.flanvas.postMessage(message)
 *   Android  window.FlanvasAndroid.postMessage(JSON string)
 *   iframe   parent.postMessage({flanvas: message}, '*')
 * and a 'flanvas' DOM event on window in every case.
 */
(function (global) {
'use strict';

const F = global.flanvas;
if (!F) throw new Error('Load flanvas.js before control.js');

const COMMANDS = ['play', 'stop', 'gotoAndPlay', 'gotoAndStop', 'nextFrame', 'prevFrame', 'get', 'set', 'call', 'info', 'emit'];

class Controller {
	constructor({ movie, root }) {
		if (!root) throw new Error('flanvas.control needs the {movie, root} that flanvas.swf.play() returns');
		this.movie = movie || null;
		this.root = root;
		this._local = {};
	}

	/** The display object at a dotted path of instance names: '' or 'root' is the root, 'stage' the stage. */
	resolve(path) {
		if (path && typeof path === 'object') return path;
		if (!path || path === 'root') return this.root;
		if (path === 'stage') return this.root.stage || F.stage;
		let o = this.root;
		for (const name of String(path).split('.')) {
			if (name === 'root' && o === this.root) continue;
			const next = name === 'parent' ? o.parent : (o.getChildByName ? o.getChildByName(name) : null);
			if (!next) throw new Error('No instance named "' + name + '" in ' + (o === this.root ? 'the root' : '"' + (o.name || '?') + '"') + ' (path "' + path + '")');
			o = next;
		}
		return o;
	}

	_clip(path, what) {
		const o = this.resolve(path);
		if (typeof o[what] !== 'function') throw new Error('"' + (path || 'root') + '" has no timeline (' + what + ')');
		return o;
	}

	play(path) { this._clip(path, 'play').play(); }
	stop(path) { this._clip(path, 'stop').stop(); }
	gotoAndPlay(frame, path) { this._clip(path, 'gotoAndPlay').gotoAndPlay(frame); }
	gotoAndStop(frame, path) { this._clip(path, 'gotoAndStop').gotoAndStop(frame); }
	nextFrame(path) { this._clip(path, 'nextFrame').nextFrame(); }
	prevFrame(path) { this._clip(path, 'prevFrame').prevFrame(); }

	get(path, prop) { return plain(this.resolve(path)[prop]); }

	/** set(path, 'x', 10) or set(path, {x: 10, y: 20}). */
	set(path, prop, value) {
		const o = this.resolve(path);
		if (prop && typeof prop === 'object') { for (const k of Object.keys(prop)) o[k] = prop[k]; } else o[prop] = value;
	}

	call(path, method, ...args) {
		const o = this.resolve(path);
		if (typeof o[method] !== 'function') throw new Error('"' + (path || 'root') + '" has no method ' + method);
		return plain(o[method](...args));
	}

	/** A summary of an instance: its timeline, position and named children. */
	info(path) {
		const o = this.resolve(path);
		const out = { name: o.name, type: o.constructor && o.constructor.name, x: o.x, y: o.y, scaleX: o.scaleX, scaleY: o.scaleY, rotation: o.rotation, alpha: o.alpha, visible: o.visible };
		if ('currentFrame' in o) Object.assign(out, { currentFrame: o.currentFrame, totalFrames: o.totalFrames, currentLabel: o.currentLabel || null, isPlaying: !!o.isPlaying, labels: (o.currentLabels || []).map(l => ({ name: l.name, frame: l.frame })) });
		if (o.numChildren !== undefined) {
			out.children = [];
			for (let i = 0; i < o.numChildren; ++i) { const c = o.getChildAt(i); if (c.name && !/^instance\d+$/.test(c.name)) out.children.push(c.name); }
		}
		if (o === this.root && this.movie) Object.assign(out, { width: this.movie.width, height: this.movie.height, frameRate: this.movie.frameRate });
		return plain(out);
	}

	/** Movie events (frame scripts call movie.emit(name, data)); '*' receives (name, data) for all of them. */
	on(name, fn) { if (this.movie) this.movie.on(name, fn); else (this._local[name] || (this._local[name] = [])).push(fn); return this; }
	off(name, fn) { if (this.movie) this.movie.off(name, fn); return this; }
	emit(name, data) {
		if (this.movie) { this.movie.emit(name, data); return; }
		for (const fn of this._local[name] || []) fn(data, name);
		for (const fn of this._local['*'] || []) fn(name, data);
	}

	/** Runs a command by name with an array of arguments (what the native bridge uses). */
	run(command, args) {
		if (!COMMANDS.includes(command)) throw new Error('Unknown command "' + command + '". Commands: ' + COMMANDS.join(', '));
		return this[command](...(args || []));
	}
}

/** Values that survive JSON (display objects become a short description). */
function plain(v) {
	if (v === undefined || v === null || typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') return v === undefined ? null : v;
	if (typeof v === 'function') return null;
	if (Array.isArray(v)) return v.map(plain);
	if (v instanceof F.DisplayObject) return { name: v.name, type: v.constructor.name };
	try { return JSON.parse(JSON.stringify(v)); } catch (e) { return String(v); }
}

function defaultSend(message) {
	try { if (global.webkit && global.webkit.messageHandlers && global.webkit.messageHandlers.flanvas) global.webkit.messageHandlers.flanvas.postMessage(message); } catch (e) {}
	try { if (global.FlanvasAndroid && global.FlanvasAndroid.postMessage) global.FlanvasAndroid.postMessage(JSON.stringify(message)); } catch (e) {}
	try { if (global.parent && global.parent !== global) global.parent.postMessage({ flanvas: message }, '*'); } catch (e) {}
	try { if (typeof CustomEvent === 'function' && global.dispatchEvent) global.dispatchEvent(new CustomEvent('flanvas', { detail: message })); } catch (e) {}
}

/** Exposes a controller to a hosting app as window.flanvasBridge, and tells the app it's ready. */
function bridge(controller, { send = defaultSend } = {}) {
	controller.on('*', (name, data) => send({ type: 'event', name, data: plain(data) }));
	const api = {
		controller,
		commands: COMMANDS.slice(),
		/** Runs a command; returns a JSON string {ok: true, value} or {ok: false, error}. */
		call(command, args) {
			try {
				if (typeof args === 'string') args = JSON.parse(args);
				return JSON.stringify({ ok: true, value: plain(controller.run(command, args)) });
			} catch (e) {
				return JSON.stringify({ ok: false, error: String(e && e.message || e) });
			}
		},
		send
	};
	global.flanvasBridge = api;
	addEventListenerSafe('error', (e) => send({ type: 'error', message: String(e.message || e) }));
	send({ type: 'ready', info: controller.info() });
	return api;
}

function addEventListenerSafe(type, fn) { if (typeof global.addEventListener === 'function') global.addEventListener(type, fn); }

F.control = (handle) => new Controller(handle);
F.bridge = bridge;
F.Controller = Controller;

})(typeof window !== 'undefined' ? window : globalThis);
