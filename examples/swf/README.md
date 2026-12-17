# Sample SWF files

These small movies were made in Adobe Flash and come from the visual regression tests of
[Ruffle](https://github.com/ruffle-rs/ruffle) (`tests/tests/swfs/`), which is dual licensed
under the MIT and Apache 2.0 licenses. They are used here to demonstrate the Flanvas SWF player.

| File | Ruffle test |
| --- | --- |
| drop-shadow.swf | filters/drop_shadow |
| glow.swf | filters/glow |
| gradients.swf | simple_shapes/gradients/gradients |
| masks.swf | simple_shapes/masks |
| morph.swf | cache_as_bitmap/morph |
| radial-gradients.swf | gradient_issue_9892 |

`as2-demo.swf` is not from Ruffle: `make-as2-demo.js` builds it from hand-assembled
ActionScript 2 bytecode to show the AVM1 interpreter (drawing API, `onEnterFrame`, dragging).
