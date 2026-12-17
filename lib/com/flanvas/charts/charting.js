/**
 * Simple Flex-style charts for Flanvas: LineChart (+ LineSeries, CategoryAxis),
 * PieChart (+ PieSeries) and Legend.
 *
 *   var chart = new com.flanvas.charts.LineChart();
 *   chart.horizontalAxis = new com.flanvas.charts.CategoryAxis('Month');
 *   chart.series = [new com.flanvas.charts.LineSeries('Profit')];
 *   chart.dataProvider = [{Month: 'Jan', Profit: 2000}, ...];
 *   stage.addChild(chart);
 *
 * Requires src/flanvas.js.
 */
(function (global) {
'use strict';
const F = global.flanvas;
const { Sprite, TextField, TextFormat, Event, MouseEvent } = F;

const PALETTE = [0x2a6fdb, 0xe0533d, 0x2fa36b, 0xf2a93b, 0x8657c6, 0x1aa6b7, 0xd94f8a, 0x6b7a8f];

function rows(dp) {
	if (!dp) return [];
	if (Array.isArray(dp)) return dp;
	if (dp.source) return dp.source;
	return Array.from(dp);
}

function label(text, size, color, align) {
	const tf = new TextField();
	tf.defaultTextFormat = new TextFormat('_sans', size || 11, color === undefined ? 0x444444 : color, null, null, null, null, null, align || 'left');
	tf.autoSize = 'left';
	tf.mouseEnabled = false;
	tf.text = text;
	return tf;
}

class AxisBase extends F.EventDispatcher {
	constructor() { super(); this.title = null; this.displayName = null; }
}

class CategoryAxis extends AxisBase {
	constructor(categoryField = null) { super(); this.categoryField = categoryField; this.dataProvider = null; }
}

class Series extends Sprite {
	constructor() {
		super();
		this.chart = null;
		this.displayName = null;
		this.color = null;
	}
	render() {}
}

class LineSeries extends Series {
	constructor(yField = null, displayName = null) {
		super();
		this.yField = yField;
		this.displayName = displayName || yField;
		this.lineWidth = 2;
	}
}

class PieSeries extends Series {
	constructor(field = null, nameField = null) {
		super();
		this.field = field;
		this.nameField = nameField;
		this.explodeRadius = 0;
		this.labelPosition = 'inside';
	}
}

class ChartBase extends Sprite {
	constructor() {
		super();
		this._series = [];
		this._dataProvider = null;
		this._w = 400; this._h = 300;
		this.showDataTips = false;
		this.addEventListener(Event.ADDED_TO_STAGE, () => this.invalidateSeries());
	}
	get series() { return this._series; }
	set series(arr) { this._series = arr || []; this.invalidateSeries(); }
	get dataProvider() { return this._dataProvider; }
	set dataProvider(dp) { this._dataProvider = dp; this.invalidateSeries(); }
	setActualSize(w, h) { this._w = w; this._h = h; this.invalidateSeries(); }
	seriesColor(i) { const s = this._series[i]; return s && s.color !== null ? s.color : PALETTE[i % PALETTE.length]; }
	invalidateSeries() {
		this.removeChildren();
		this.graphics.clear();
		if (!this._series.length || !this._dataProvider) return;
		this.draw();
	}
	draw() {}
}

class CartesianChart extends ChartBase {
	constructor() { super(); this.horizontalAxis = null; this.verticalAxis = null; this.gutter = { left: 50, right: 10, top: 10, bottom: 30 }; }
}

class LineChart extends CartesianChart {
	draw() {
		const data = rows(this._dataProvider);
		const g = this.gutter;
		const w = this._w - g.left - g.right, h = this._h - g.top - g.bottom;
		let max = -Infinity, min = Infinity;
		for (const s of this._series) for (const r of data) { const v = +r[s.yField]; if (!isNaN(v)) { max = Math.max(max, v); min = Math.min(min, v); } }
		if (!isFinite(max)) return;
		min = Math.min(0, min);
		if (max === min) max = min + 1;
		const step = niceStep((max - min) / 5);
		max = Math.ceil(max / step) * step;
		min = Math.floor(min / step) * step;
		const xAt = (i) => g.left + (data.length > 1 ? i * w / (data.length - 1) : w / 2);
		const yAt = (v) => g.top + h - (v - min) / (max - min) * h;

		// grid and axis labels
		const gr = this.graphics;
		gr.lineStyle(1, 0xdddddd);
		for (let v = min; v <= max + step / 2; v += step) {
			gr.moveTo(g.left, Math.round(yAt(v)) + 0.5); gr.lineTo(g.left + w, Math.round(yAt(v)) + 0.5);
			const tf = this.addChild(label(String(+v.toFixed(6))));
			tf.x = g.left - tf.width - 4; tf.y = yAt(v) - tf.height / 2;
		}
		gr.lineStyle(1, 0x888888);
		gr.moveTo(g.left, g.top); gr.lineTo(g.left, g.top + h); gr.lineTo(g.left + w, g.top + h);
		gr.lineStyle();
		const cat = this.horizontalAxis && this.horizontalAxis.categoryField;
		data.forEach((r, i) => {
			const tf = this.addChild(label(cat ? String(r[cat]) : String(i + 1)));
			tf.x = xAt(i) - tf.width / 2; tf.y = g.top + h + 4;
		});

		this._series.forEach((s, si) => {
			s.chart = this;
			s.graphics.clear();
			s.removeChildren();
			const color = this.seriesColor(si);
			s.graphics.lineStyle(s.lineWidth, color);
			let first = true;
			data.forEach((r, i) => {
				const v = +r[s.yField];
				if (isNaN(v)) { first = true; return; }
				if (first) s.graphics.moveTo(xAt(i), yAt(v)); else s.graphics.lineTo(xAt(i), yAt(v));
				first = false;
			});
			s.graphics.lineStyle();
			data.forEach((r, i) => {
				const v = +r[s.yField];
				if (isNaN(v)) return;
				const dot = new Sprite();
				dot.graphics.beginFill(0xffffff); dot.graphics.lineStyle(2, color);
				dot.graphics.drawCircle(0, 0, 3.5); dot.graphics.endFill();
				dot.x = xAt(i); dot.y = yAt(v);
				if (this.showDataTips) this._dataTip(dot, (s.displayName || s.yField) + ': ' + v);
				s.addChild(dot);
			});
			this.addChild(s);
		});
	}
	_dataTip(dot, text) {
		let tip = null;
		dot.addEventListener(MouseEvent.ROLL_OVER, () => {
			tip = label(text, 11, 0xffffff);
			tip.background = true; tip.backgroundColor = 0x333333;
			const p = this.globalToLocal(dot.localToGlobal(new F.Point(0, 0)));
			tip.x = p.x + 8; tip.y = p.y - 24;
			this.addChild(tip);
		});
		dot.addEventListener(MouseEvent.ROLL_OUT, () => { if (tip && tip.parent) tip.parent.removeChild(tip); tip = null; });
	}
}

class PieChart extends ChartBase {
	draw() {
		const s = this._series[0];
		const data = rows(this._dataProvider);
		const total = data.reduce((n, r) => n + Math.max(0, +r[s.field] || 0), 0);
		if (!total) return;
		s.chart = this;
		s.graphics.clear();
		s.removeChildren();
		const r = Math.min(this._w, this._h) / 2 - 10;
		const cx = this._w / 2, cy = this._h / 2;
		let a = -Math.PI / 2;
		data.forEach((row, i) => {
			const v = Math.max(0, +row[s.field] || 0);
			const sweep = v / total * Math.PI * 2;
			const mid = a + sweep / 2;
			const ex = s.explodeRadius * Math.cos(mid), ey = s.explodeRadius * Math.sin(mid);
			const wedge = new Sprite();
			wedge.graphics.beginFill(PALETTE[i % PALETTE.length]);
			wedge.graphics.lineStyle(1, 0xffffff);
			wedge.graphics.moveTo(cx + ex, cy + ey);
			wedge.graphics.arc(cx + ex, cy + ey, r, a, a + sweep);
			wedge.graphics.lineTo(cx + ex, cy + ey);
			wedge.graphics.endFill();
			s.addChild(wedge);
			if (s.nameField && sweep > 0.25) {
				const tf = label(String(row[s.nameField]), 11, 0xffffff);
				const lr = s.labelPosition === 'outside' ? r + 14 : r * 0.62;
				tf.x = cx + ex + Math.cos(mid) * lr - tf.width / 2;
				tf.y = cy + ey + Math.sin(mid) * lr - tf.height / 2;
				if (s.labelPosition === 'outside') tf.textColor = 0x444444;
				s.addChild(tf);
			}
			a += sweep;
		});
		this.addChild(s);
	}
}

class Legend extends Sprite {
	constructor() { super(); this._dataProvider = null; }
	get dataProvider() { return this._dataProvider; }
	set dataProvider(chart) { this._dataProvider = chart; this.refresh(); }
	refresh() {
		this.removeChildren();
		const chart = this._dataProvider;
		if (!chart) return;
		let y = 0;
		const entries = chart instanceof PieChart && chart.series[0]
			? rows(chart.dataProvider).map((r, i) => [String(r[chart.series[0].nameField]), PALETTE[i % PALETTE.length]])
			: chart.series.map((s, i) => [s.displayName || s.yField, chart.seriesColor(i)]);
		for (const [name, color] of entries) {
			const sw = new Sprite();
			sw.graphics.beginFill(color); sw.graphics.drawRect(0, 0, 12, 12); sw.graphics.endFill();
			sw.y = y;
			const tf = label(name, 12);
			tf.x = 18; tf.y = y - 2;
			this.addChild(sw); this.addChild(tf);
			y += 18;
		}
	}
}

function niceStep(raw) {
	const p = Math.pow(10, Math.floor(Math.log10(raw)));
	const n = raw / p;
	return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * p;
}

const charts = { LineChart, PieChart, CartesianChart, CategoryAxis, LineSeries, PieSeries, Legend, chartClasses: { ChartBase, AxisBase, Series } };
const com = global.com || (global.com = {});
com.flanvas = com.flanvas || {};
com.flanvas.charts = Object.assign(com.flanvas.charts || {}, charts);
F.charts = charts;
})(typeof window !== 'undefined' ? window : globalThis);
