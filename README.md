Flanvas
=======

Flanvas is an ActionScript 3 style display list for the HTML5 `<canvas>`. You write
Flash-like code (`Sprite`, `MovieClip`, `graphics.beginFill`, `addEventListener`,
`ENTER_FRAME`) and it renders to a canvas with no plugin.

It also includes **swf2flanvas**, which converts `.swf` files so they run on the
Flanvas runtime.

**Live demos:** [examples](https://jacksonkr.github.io/Flanvas/examples/) ·
[SWF player](https://jacksonkr.github.io/Flanvas/examples/swf-player.html)

```html
<canvas id="myCanvas" width="550" height="400"></canvas>
<script src="src/flanvas.js"></script>
<script>
stage.canvas = document.getElementById('myCanvas');

var box = new Sprite();
box.graphics.beginFill(0x009900);
box.graphics.drawRect(-25, -25, 50, 50);
box.graphics.endFill();
box.x = 100; box.y = 100;
box.buttonMode = true;
box.addEventListener(MouseEvent.CLICK, function() { box.scaleX *= 1.1; });
box.addEventListener(Event.ENTER_FRAME, function() { box.rotation += 2; });
stage.addChild(box);
</script>
```

Getting started
---------------

    npm start          # static server on http://localhost:8080 (open /examples/)
    npm test           # unit tests (node --test, no dependencies)

Node 18 or newer is needed for the tools. The runtime itself has no dependencies
and runs in any modern browser.

Some examples load images or SWFs, and browsers block those from `file://`
pages, so open the examples through the server.

What's there
------------

`src/flanvas.js` provides these as globals and under `flanvas.*` / `com.flanvas.*`:

* **display**: `Stage` (`stage`), `DisplayObject`, `DisplayObjectContainer`, `Sprite`,
  `Shape`, `MovieClip` (timeline, `gotoAndPlay`/`gotoAndStop`, labels,
  `addFrameScript`), `SimpleButton`, `Bitmap`, `BitmapData`, `Loader`, `Graphics`
  * Graphics supports solid, gradient and bitmap fills, line styles,
    `drawRect`/`drawRoundRect`/`drawCircle`/`drawEllipse`, `curveTo`/`cubicCurveTo`,
    and the older canvas-style calls (`fillStyle`, `fill`, `stroke`, `arc`) that the
    original examples used.
* **transforms**: `x`, `y`, `scaleX`/`scaleY`, `rotation`, `alpha`, `width`/`height`,
  `transform.matrix`, `transform.colorTransform`, `localToGlobal`/`globalToLocal`,
  `getBounds`, `hitTestPoint`, `mask`, `blendMode`, `filters` (`DropShadowFilter`,
  `GlowFilter` with inner/knockout, `BlurFilter`, `ColorMatrixFilter`), `scrollRect`, `visible`,
  `cacheAsBitmap` (drawn once and reused, snapped to whole pixels, until something inside
  changes or it is scaled, rotated or recolored)
* **events**: capture/target/bubble phases, `MouseEvent` (click, double-click,
  over/out, roll over/out, wheel, drag via `startDrag`), `KeyboardEvent`, `FocusEvent`,
  `TouchEvent` (begin, move, end, tap; one per finger once
  `Multitouch.inputMode = MultitouchInputMode.TOUCH_POINT`, as in Flash),
  `Event.ENTER_FRAME`, `ADDED_TO_STAGE`, `Timer`
  * As with the Flash plugin, a movie that has focus (clicked or tabbed to) keeps the
    arrow keys, Space, Page Up/Down, Home and End from scrolling the page.
* **text**: `TextField` (dynamic and input, `wordWrap`, `autoSize`, `border`,
  `background`, `htmlText` with basic tags), `TextFormat`
* **geometry**: `Point`, `Rectangle`, `Matrix`, `ColorTransform`
* **other**: `URLRequest`, `URLLoader`, `Sound`, `navigateToURL`, `getTimer`, `trace`,
  `ArrayCollection`

Native browser `Event`/`MouseEvent`/`KeyboardEvent`/`TouchEvent` are not replaced. Flanvas adds the
AS3 constants such as `MouseEvent.CLICK` to them.

Subclass display objects with ES6 classes:

```js
class Ball extends Sprite {
	constructor(color) {
		super();
		this.graphics.beginFill(color);
		this.graphics.drawCircle(0, 0, 20);
		this.addEventListener(Event.ENTER_FRAME, () => this.y += 1);
	}
}
```

Add-ons in `lib/`:

* `lib/caurina/transitions/Tweener.js` provides `Tweener.addTween(target, {x: 100, time: 1, transition: 'easeOutBounce'})`
  with all the Penner easings.
* `lib/com/flanvas/charts/charting.js` provides `LineChart`, `PieChart`, `Legend`, `LineSeries`, `PieSeries` and `CategoryAxis`.

Converting SWF files
--------------------

    node tools/swf2flanvas.js movie.swf                 # writes movie-flanvas/
    node tools/swf2flanvas.js movie.swf -o out/ --name intro
    node tools/swf2flanvas.js movie.swf --info          # what's inside, and what won't convert
    node tools/swf2flanvas.js movie.swf --json          # movie data as plain JSON

The output folder contains `movie.html`, `movie.flanvas.js` (the converted movie data)
and a copy of the runtime. It opens straight from disk, with no server needed.

You can also play SWFs directly in the browser without converting them first:

```html
<script src="src/flanvas.js"></script>
<script src="src/swf/parser.js"></script>
<script src="src/swf/avm1.js"></script>   <!-- optional: runs ActionScript 1/2 -->
<script src="src/swf/player.js"></script>
<script>
flanvas.swf.play('movie.swf', document.getElementById('myCanvas')).then(function (r) {
	r.root.gotoAndStop('intro');                 // the main timeline is a MovieClip
	var thing = r.movie.createSymbol('Thing');  // exported library symbols
});
</script>
```

`examples/swf-player.html` is a drag-and-drop player.

Movies made in [Flanvas Studio](https://github.com/jacksonkr/flanvas-studio), the web-based editor,
can carry JavaScript frame scripts. Those only run when the page asks for them, with
`flanvas.swf.play(data, canvas, {scripts: true})`, because they are ordinary code with full access to the page.

**Controlling a movie** (`src/control.js`, after the player): pages and apps drive a playing movie by
instance names, and frame scripts talk back with `movie.emit(name, data)`.

```js
flanvas.swf.play(data, canvas, {scripts: true}).then(function (handle) {
	var c = flanvas.control(handle);
	c.gotoAndPlay('intro');                  // the main timeline: a label or a frame number
	c.stop('car.frontWheel');                // any instance, by instance names from the root
	c.set('car', {x: 200, alpha: 0.5});
	c.on('finished', function (data) {});    // a frame script ran movie.emit('finished', data)
	flanvas.bridge(c);                       // also expose it to an iOS/Android web view or a parent page
});
```

`flanvas.bridge` is what [flanvas-ios](https://github.com/jacksonkr/flanvas-ios) and
[flanvas-android](https://github.com/jacksonkr/flanvas-android) use to play Flanvas Studio movies in apps.
`stage.setDisplaySize(width, height)` shows the stage at another size on the page, drawn sharply at that size.

**Converted:**

* shapes: solid, linear, radial and focal gradients, bitmap fills, line styles
* morph shapes
* sprites/movie clips with nested timelines, frame labels, and instance names (`root.myClip`)
* masks (clip layers)
* color transforms
* filters (drop shadow and glow including inner/knockout, blur, color matrix)
* blend modes
* bitmaps (JPEG with or without alpha, lossless)
* fonts and static text, and dynamic/input text fields
* buttons (up/over/down/hit states and button actions)
* event and stream sounds (MP3, PCM)
* compressed (`CWS`) files
* **ActionScript 1 and 2** (Flash 4 to 8), run by an interpreter (`src/swf/avm1.js`):
  frame scripts, `on()`/`onClipEvent()` handlers, `#initclip`, AS2 classes and
  `Object.registerClass`, `attachMovie`/`duplicateMovieClip`/`createEmptyMovieClip`,
  the drawing API, `onEnterFrame`/`onPress`/`onRelease` and other handlers, `Key`,
  `Mouse`, `Color`, `setInterval`, text field variables, and the core classes
  (`Array`, `String`, `Math`, `Date` ...). It is checked against Ruffle's AVM1 test
  suite. Scripts can't touch the host page's JavaScript objects.

**Not converted** (`--info` lists what a file uses):

* **ActionScript 3.** Its bytecode is not run. Recreate the logic in JavaScript
  against the converted symbols: the display API is the same.
* ActionScript 1/2 `loadMovie`, `loadVariables`, `XML`, `LoadVars`, `LocalConnection`,
  `SharedObject` and other networking or storage classes.
* LZMA-compressed (`ZWS`) files. Re-save them with zlib compression.
* Video, ADPCM/Nellymoser sounds, pixel bender shaders, 9-slice scaling.
* Bevel, gradient glow/bevel and convolution filters. Blur is the same in both
  directions (canvas can't blur x and y separately).
* Reflect/repeat gradients on strokes (fills are exact).
* Device fonts use the browser's nearest font.

For safety, `getURL` only opens http(s) and mailto links, and only after a click.

Status
------

Flanvas is under active development again. It was paused in 2017; since then the runtime
has been rewritten in modern JavaScript, the SWF converter was added, and the examples,
Tweener and charting libraries were brought up to date. Issues and pull requests are welcome.
The original 2010 code is kept under the `legacy-2010` tag.

The SWF renderer is checked against Flash's own output using visual test movies from the
[Ruffle](https://github.com/ruffle-rs/ruffle) project. Most match to within 1% of pixels.

Contributors
------------

  * [Jackson Rollins](https://github.com/jacksonkr)

Past contributors: Tyson Soelberg (2011)

License: MIT
