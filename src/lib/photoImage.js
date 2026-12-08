/**
 * Turns what a phone sent into the copy we keep: a JPEG of at most 1600 pixels a side, the right way up, with
 * every hidden detail (where and when it was taken, which phone) left behind. Needs the "sharp" add-on; if it
 * cannot be loaded, traveller photos are switched off and the rest of the server carries on.
 */
let sharp = null;
try {
  sharp = require("sharp");
  sharp.cache(false); // the free server has little memory
  sharp.concurrency(1);
} catch (err) {
  console.warn(`[photos] OFF: the image add-on could not be loaded (${err.code || err.message})`);
}

const MAX_SIDE = 1600;
const MIN_SIDE = 400;
const MAX_PIXELS = 80_000_000;
const KINDS = ["jpeg", "png", "webp"];

/** Something is wrong with the picture itself; the message is written for the person who sent it. */
class UnreadablePhoto extends Error {}

// One at a time, so several uploads together cannot run the server out of memory.
let line = Promise.resolve();
function inTurn(task) {
  const run = line.then(task);
  line = run.catch(() => {});
  return run;
}

function prepare(bytes) {
  return inTurn(async () => {
    const cannotRead = "We couldn't read that photo. Please choose a JPEG or PNG picture.";
    const open = () => sharp(bytes, { limitInputPixels: MAX_PIXELS });
    const meta = await open()
      .metadata()
      .catch(() => {
        throw new UnreadablePhoto(cannotRead);
      });
    if (!KINDS.includes(meta.format)) throw new UnreadablePhoto(cannotRead);
    if (Math.min(meta.width, meta.height) < MIN_SIDE) throw new UnreadablePhoto("That photo is too small. Please choose a larger one.");
    try {
      const { data, info } = await open()
        .rotate() // apply the camera's "which way up" before that note is thrown away
        .resize({ width: MAX_SIDE, height: MAX_SIDE, fit: "inside", withoutEnlargement: true })
        .flatten({ background: "#ffffff" })
        .jpeg({ quality: 80 })
        .toBuffer({ resolveWithObject: true });
      return { data, width: info.width, height: info.height };
    } catch {
      throw new UnreadablePhoto(cannotRead);
    }
  });
}

module.exports = { prepare, UnreadablePhoto, ready: () => !!sharp };
