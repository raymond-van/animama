import {
  previewSceneEntry,
  type PreviewSceneEffect,
} from "@/lib/avatar/motion-authoring/preview/previewMedia";

import { raysPath } from "@/lib/scene-vfx/layerGeometry";
import type {
  SceneBackgroundGradientLayer,
  SceneBackgroundRaysScreen,
  SceneVFXEntry,
} from "@/lib/scene-vfx/types";

import { ReviewStage, TILE_BACKDROP } from "../effect-render/reviewStage";

/**
 * The page side of the Scene Effect snapshot trial (driven by
 * `scripts/effect-scene-trial.mjs`). It mounts the app's real Scene layers as
 * the review renderer does (`../effect-render/reviewStage.tsx`, without an
 * Avatar canvas) and then tries to turn that DOM into pixels with page code
 * only, which is all the app has: clone the stage, make the clone
 * self-contained, wrap it in an SVG `<foreignObject>`, load the SVG as an
 * image, draw it on a canvas and read the canvas back. The driver compares the
 * result with a Playwright screenshot of the same element.
 *
 * It also draws stand-alone SVG documents as images, to learn how restricted
 * SVG art behaves on a canvas in each browser engine, and sizes the
 * alternative to a snapshot: a canvas painter, here for two layer kinds only.
 *
 * It measures and reports; nothing here is product code.
 */

/**
 * How the clone is made self-contained.
 *
 * - `computed`: every element carries its computed style inline, read after
 *   the animations were seeked, so an animated value is already the value at
 *   that instant; no stylesheet and no animation travels with the clone.
 * - `stylesheet`: the clone keeps its classes and inline styles and the
 *   document's stylesheet text travels with it; each CSS animation is paused
 *   with a negative delay so that it rests at the seeked instant.
 */
type SnapshotStrategy = "computed" | "stylesheet";

type SnapshotOptions = {
  strategy: SnapshotStrategy;
  /** How the SVG reaches the `Image`. */
  url: "blob" | "data";
  /** Wait for `image.decode()` after the image loads, before drawing. */
  decode?: boolean;
  /** Times the image is drawn; a later draw replaces the earlier one. */
  draws?: number;
  /** Milliseconds waited before each draw after the first. */
  settleMs?: number;
};

type SnapshotFailure = {
  /** The step that failed. */
  step: "prepare" | "load" | "draw" | "read" | "encode";
  name: string;
  message: string;
};

type SnapshotResult = {
  ok: boolean;
  /** The canvas refused to give its pixels back (a `SecurityError`). */
  tainted: boolean;
  error: SnapshotFailure | null;
  /** The snapshot as a PNG, when the canvas could be read. */
  dataUrl: string | null;
  elements: number;
  svgBytes: number;
  /** Milliseconds per step; `total` ends when the pixels are read back. */
  ms: {
    clone: number;
    images: number;
    serialize: number;
    load: number;
    draw: number;
    read: number;
    total: number;
  };
};

type SceneTrialRequest = {
  scene: PreviewSceneEffect;
  width: number;
  height: number;
};

type SvgDrawRequest = {
  svg: string;
  /** Side of the square canvas, in pixels. */
  size: number;
  /** Pixels to report, e.g. where a script would have changed a colour. */
  probes?: { x: number; y: number }[];
  /** Milliseconds to wait after drawing, for any late request to leave. */
  lingerMs?: number;
};

type SvgDrawResult = {
  loaded: boolean;
  naturalWidth: number;
  naturalHeight: number;
  tainted: boolean;
  error: SnapshotFailure | null;
  /** Share of pixels with any alpha, drawn into the whole canvas. */
  drawnShare: number | null;
  /** The same, drawn at the image's own size (`drawImage(image, 0, 0)`). */
  drawnShareAtNaturalSize: number | null;
  /** RGBA of each of the `probes`. */
  probePixels: number[][] | null;
  dataUrl: string | null;
};

const XHTML = "http://www.w3.org/1999/xhtml";
const SVG = "http://www.w3.org/2000/svg";

let stage: ReviewStage | null = null;
/** The open Scene's runtime entry, which the trial painter draws from. */
let stageEntry: SceneVFXEntry | null = null;
/** What the page's Content Security Policy refused, when it has one. */
const policyViolations: string[] = [];
document.addEventListener("securitypolicyviolation", (event) => {
  policyViolations.push(
    `${event.violatedDirective} ${event.blockedURI.slice(0, 80)}`,
  );
});
let stageSize = { width: 0, height: 0 };
/** Fetched images as data URLs, by their page URL, for the shown Scene. */
const dataUrls = new Map<string, Promise<string>>();

const delay = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Two animation frames: styles applied and one frame painted. */
const nextPaint = () =>
  new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );

function failure(step: SnapshotFailure["step"], error: unknown) {
  return {
    step,
    name: error instanceof Error ? error.name : "Error",
    message: error instanceof Error ? error.message : String(error),
  };
}

/** Load `url` into an `Image`; rejects when it fails or takes 15 seconds. */
function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    const timer = setTimeout(
      () => reject(new Error("The image did not load within 15 seconds.")),
      15_000,
    );
    image.onload = () => {
      clearTimeout(timer);
      resolve(image);
    };
    image.onerror = () => {
      clearTimeout(timer);
      reject(new Error("The image failed to load."));
    };
    image.src = url;
  });
}

/** Mount the Scene's real layers on a fresh stage, at Scene time 0. */
async function openSceneTrial(request: SceneTrialRequest) {
  closeSceneTrial();
  stageSize = { width: request.width, height: request.height };
  // Decoded first, so the first screenshot already shows every image.
  await Promise.all(Object.values(request.scene.imageUrls).map(loadImage));
  stage = new ReviewStage(request.width, request.height);
  stageEntry = previewSceneEntry(request.scene);
  stage.bands.showScene(stageEntry, 0);
  await nextPaint();
  const all = [...stage.element.querySelectorAll("*")];
  return {
    elements: all.length,
    layers: all
      .map(
        (element) =>
          element.getAttribute("data-scene-vfx-layer") ??
          (element.getAttribute("data-scene-vfx-kind") === "focus_lines"
            ? "focus_lines"
            : null),
      )
      .filter((layer): layer is string => layer !== null),
  };
}

/** Pause the Scene's animations at `time` seconds and let the page paint. */
async function seekSceneTrial(time: number) {
  if (!stage) throw new Error("No Scene is open.");
  await stage.seek(time);
  await nextPaint();
  return {
    animations: stage.element.getAnimations({ subtree: true }).length,
  };
}

function closeSceneTrial() {
  stage?.dispose();
  stage = null;
  stageEntry = null;
  dataUrls.clear();
}

/** `url` as a data URL; the page fetches it once per Scene. */
function asDataUrl(url: string): Promise<string> {
  let pending = dataUrls.get(url);
  if (!pending) {
    pending = fetch(url)
      .then((response) => {
        if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
        return response.blob();
      })
      .then(
        (blob) =>
          new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result));
            reader.onerror = () => reject(reader.error);
            reader.readAsDataURL(blob);
          }),
      );
    dataUrls.set(url, pending);
  }
  return pending;
}

/** `url(…)` tokens of a CSS value: quoted either way, or bare. */
const CSS_URL =
  /url\(\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^)"']*))\s*\)/g;

/**
 * A `background-image` value with every URL the page would fetch replaced by
 * a data URL: an SVG drawn as an image may not load anything.
 */
async function inlineCssUrls(value: string): Promise<string> {
  const fetched = new Map<string, string>();
  for (const match of value.matchAll(CSS_URL)) {
    const url = (match[1] ?? match[2] ?? match[3]).replace(/\\(.)/g, "$1");
    if (!url.startsWith("data:")) fetched.set(url, await asDataUrl(url));
  }
  return value.replace(CSS_URL, (token, double, single, bare) => {
    const url = String(double ?? single ?? bare).replace(/\\(.)/g, "$1");
    const inlined = fetched.get(url);
    return inlined ? `url("${inlined}")` : token;
  });
}

/**
 * Background images of the clone, as one class per distinct value, so an
 * image a marquee repeats two hundred times is embedded once.
 */
class BackgroundRules {
  private readonly classes = new Map<string, string>();
  private readonly pending: { clone: Element; value: string }[] = [];

  /** Give `clone` the background image `value` once `apply` has run. */
  add(clone: Element, value: string): void {
    this.pending.push({ clone, value });
  }

  /** Inline the images and tag the clones; returns the rules' CSS text. */
  async apply(): Promise<string> {
    for (const { clone, value } of this.pending) {
      const inlined = await inlineCssUrls(value);
      let name = this.classes.get(inlined);
      if (!name) {
        name = `scene-trial-image-${this.classes.size}`;
        this.classes.set(inlined, name);
      }
      clone.setAttribute(
        "class",
        [clone.getAttribute("class"), name].filter(Boolean).join(" "),
      );
    }
    return [...this.classes]
      .map(([value, name]) => `.${name}{background-image:${value} !important}`)
      .join("\n");
  }
}

type StyleMap = Map<string, string>;

/** Properties that describe motion, which a still clone must not carry. */
const MOTION_PROPERTY = /^(-webkit-|-moz-)?(animation|transition)/;

/** An element's computed style, without motion and custom properties. */
function readStyle(element: Element): StyleMap {
  const computed = getComputedStyle(element);
  const style: StyleMap = new Map();
  for (let index = 0; index < computed.length; index += 1) {
    const name = computed[index];
    if (name.startsWith("--") || MOTION_PROPERTY.test(name)) continue;
    style.set(name, computed.getPropertyValue(name));
  }
  return style;
}

/**
 * What each kind of element computes to with no author styles, read in an
 * empty frame: the styles a clone inside an SVG image starts from.
 */
class DefaultStyles {
  private readonly frame: HTMLIFrameElement;
  private readonly styles = new Map<string, StyleMap>();

  constructor() {
    this.frame = document.createElement("iframe");
    // Laid out (not `display: none`), so used values are computed in it.
    Object.assign(this.frame.style, {
      position: "absolute",
      width: "0",
      height: "0",
      border: "0",
      visibility: "hidden",
    });
    document.body.append(this.frame);
  }

  of(element: Element): StyleMap {
    const key = `${element.namespaceURI} ${element.localName}`;
    let style = this.styles.get(key);
    if (!style) {
      const frameDocument = this.frame.contentDocument!;
      const bare = frameDocument.createElementNS(
        element.namespaceURI,
        element.localName,
      );
      let host: Element = frameDocument.body;
      if (element.namespaceURI === SVG && element.localName !== "svg") {
        host = frameDocument.createElementNS(SVG, "svg");
        frameDocument.body.append(host);
      }
      host.append(bare);
      style = readStyle(bare);
      (host === frameDocument.body ? bare : host).remove();
      this.styles.set(key, style);
    }
    return style;
  }

  dispose(): void {
    this.frame.remove();
  }
}

/**
 * The `computed` strategy: write on `clone` every computed value of `source`
 * that a bare element would not have, or that differs from the parent's (so
 * an inherited value cannot leak in), and do the same for the descendants.
 */
function inlineComputedStyles(
  source: Element,
  clone: Element,
  parent: StyleMap | null,
  defaults: DefaultStyles,
  backgrounds: BackgroundRules,
): void {
  const style = readStyle(source);
  const bare = defaults.of(source);
  const declarations: string[] = [];
  for (const [name, value] of style) {
    if (name === "background-image") continue;
    if (value !== bare.get(name) || (parent && parent.get(name) !== value))
      declarations.push(`${name}:${value}`);
  }
  clone.removeAttribute("class");
  clone.setAttribute("style", declarations.join(";"));
  const background = style.get("background-image");
  if (background && background !== "none") backgrounds.add(clone, background);
  for (let index = 0; index < source.children.length; index += 1)
    inlineComputedStyles(
      source.children[index],
      clone.children[index],
      style,
      defaults,
      backgrounds,
    );
}

/**
 * The `stylesheet` strategy: rest each CSS animation of `clone` where the
 * same animation of `source` is now. A paused animation started at delay `d`
 * sits `-d` into its timeline, so the delay is the original delay less the
 * seeked time. Fetched background images move to classes.
 */
function freezeAnimations(
  source: Element,
  clone: Element,
  backgrounds: BackgroundRules,
): void {
  const inline = (clone as HTMLElement | SVGElement).style;
  const animations = source
    .getAnimations()
    .filter(
      (animation): animation is CSSAnimation =>
        animation instanceof CSSAnimation,
    );
  if (animations.length > 0) {
    const names = getComputedStyle(source)
      .animationName.split(",")
      .map((name) => name.trim());
    inline.animationDelay = names
      .map((name) => {
        const animation = animations.find(
          (candidate) => candidate.animationName === name,
        );
        if (!animation) return "0s";
        const startDelay = Number(animation.effect?.getTiming().delay ?? 0);
        return `${startDelay - Number(animation.currentTime ?? 0)}ms`;
      })
      .join(", ");
    inline.animationPlayState = "paused";
  }
  const background = getComputedStyle(source).backgroundImage;
  if (/url\(\s*["']?(?!data:)/.test(background)) {
    inline.removeProperty("background-image");
    backgrounds.add(clone, background);
  }
  for (let index = 0; index < source.children.length; index += 1)
    freezeAnimations(
      source.children[index],
      clone.children[index],
      backgrounds,
    );
}

/** The text of every stylesheet the page can read. */
function documentCssText(): string {
  return [...document.styleSheets]
    .map((sheet) => {
      try {
        return [...sheet.cssRules].map((rule) => rule.cssText).join("\n");
      } catch {
        // A cross-origin sheet; this page has none.
        return "";
      }
    })
    .join("\n");
}

/**
 * Picture the open stage with page code only: clone, make self-contained,
 * wrap in an SVG `<foreignObject>`, load as an image, draw on a canvas and
 * read the canvas back. Never throws; each failure is reported.
 */
async function snapshotSceneTrial(
  options: SnapshotOptions,
): Promise<SnapshotResult> {
  const { width, height } = stageSize;
  const result: SnapshotResult = {
    ok: false,
    tainted: false,
    error: null,
    dataUrl: null,
    elements: 0,
    svgBytes: 0,
    ms: {
      clone: 0,
      images: 0,
      serialize: 0,
      load: 0,
      draw: 0,
      read: 0,
      total: 0,
    },
  };
  const started = performance.now();
  let mark = started;
  const lap = () => {
    const now = performance.now();
    const elapsed = now - mark;
    mark = now;
    return elapsed;
  };

  let svg: string;
  try {
    if (!stage) throw new Error("No Scene is open.");
    const source = stage.element;
    const clone = source.cloneNode(true) as HTMLElement;
    clone.removeAttribute("id");
    const backgrounds = new BackgroundRules();
    let css = "";
    if (options.strategy === "computed") {
      const defaults = new DefaultStyles();
      try {
        inlineComputedStyles(source, clone, null, defaults, backgrounds);
      } finally {
        defaults.dispose();
      }
    } else {
      freezeAnimations(source, clone, backgrounds);
      css = documentCssText();
    }
    result.elements = clone.querySelectorAll("*").length + 1;
    result.ms.clone = lap();

    css += `\n${await backgrounds.apply()}`;
    result.ms.images = lap();

    const wrapper = document.createElementNS(XHTML, "div");
    wrapper.setAttribute(
      "style",
      `position:relative;width:${width}px;height:${height}px;overflow:hidden`,
    );
    const style = document.createElementNS(XHTML, "style");
    style.textContent = css;
    wrapper.append(style, clone);
    svg =
      `<svg xmlns="${SVG}" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` +
      `<foreignObject x="0" y="0" width="${width}" height="${height}">` +
      new XMLSerializer().serializeToString(wrapper) +
      "</foreignObject></svg>";
    result.svgBytes = svg.length;
    result.ms.serialize = lap();
  } catch (error) {
    result.error = failure("prepare", error);
    return result;
  }

  const url =
    options.url === "blob"
      ? URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }))
      : `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  try {
    let image: HTMLImageElement;
    try {
      image = await loadImage(url);
    } catch (error) {
      result.error = failure("load", error);
      return result;
    }
    if (options.decode) await image.decode().catch(() => undefined);
    result.ms.load = lap();

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d", { willReadFrequently: true })!;
    try {
      context.drawImage(image, 0, 0, width, height);
      for (let draw = 1; draw < (options.draws ?? 1); draw += 1) {
        await delay(options.settleMs ?? 0);
        context.clearRect(0, 0, width, height);
        context.drawImage(image, 0, 0, width, height);
      }
    } catch (error) {
      result.error = failure("draw", error);
      return result;
    }
    result.ms.draw = lap();

    try {
      context.getImageData(0, 0, width, height);
    } catch (error) {
      result.error = failure("read", error);
      result.tainted = result.error.name === "SecurityError";
      return result;
    }
    result.ms.read = lap();
    result.ms.total = performance.now() - started;

    try {
      result.dataUrl = canvas.toDataURL("image/png");
    } catch (error) {
      result.error = failure("encode", error);
      result.tainted = result.error.name === "SecurityError";
      return result;
    }
    result.ok = true;
    return result;
  } finally {
    if (options.url === "blob") URL.revokeObjectURL(url);
  }
}

/** Share of the pixels of `data` (RGBA bytes) that have any alpha. */
function alphaShare(data: Uint8ClampedArray): number {
  let drawn = 0;
  for (let offset = 3; offset < data.length; offset += 4)
    if (data[offset] > 0) drawn += 1;
  return drawn / (data.length / 4);
}

/**
 * Draw a stand-alone SVG document as an image (a `blob:` URL of type
 * `image/svg+xml`) on a square canvas and read the canvas back.
 */
async function drawSvgTrial(request: SvgDrawRequest): Promise<SvgDrawResult> {
  const result: SvgDrawResult = {
    loaded: false,
    naturalWidth: 0,
    naturalHeight: 0,
    tainted: false,
    error: null,
    drawnShare: null,
    drawnShareAtNaturalSize: null,
    probePixels: null,
    dataUrl: null,
  };
  const { size } = request;
  const url = URL.createObjectURL(
    new Blob([request.svg], { type: "image/svg+xml" }),
  );
  try {
    let image: HTMLImageElement;
    try {
      image = await loadImage(url);
    } catch (error) {
      result.error = failure("load", error);
      return result;
    }
    result.loaded = true;
    result.naturalWidth = image.naturalWidth;
    result.naturalHeight = image.naturalHeight;

    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const context = canvas.getContext("2d", { willReadFrequently: true })!;
    try {
      context.drawImage(image, 0, 0);
      result.drawnShareAtNaturalSize = alphaShare(
        context.getImageData(0, 0, size, size).data,
      );
      context.clearRect(0, 0, size, size);
      context.drawImage(image, 0, 0, size, size);
      await delay(request.lingerMs ?? 0);
      const pixels = context.getImageData(0, 0, size, size);
      result.drawnShare = alphaShare(pixels.data);
      result.probePixels = (request.probes ?? []).map(({ x, y }) => {
        const offset = (y * size + x) * 4;
        return [...pixels.data.slice(offset, offset + 4)];
      });
      result.dataUrl = canvas.toDataURL("image/png");
    } catch (error) {
      result.error = failure("read", error);
      result.tainted = result.error.name === "SecurityError";
    }
    return result;
  } finally {
    URL.revokeObjectURL(url);
  }
}

// --- The trial painter: gradient and rays only --------------------------

/** Fill the view with a gradient layer, as `gradientCss` describes it. */
function paintGradient(
  context: CanvasRenderingContext2D,
  layer: SceneBackgroundGradientLayer,
  width: number,
  height: number,
): void {
  let gradient: CanvasGradient;
  if (layer.type === "radial") {
    // `circle farthest-corner`: the radius reaches the farthest corner.
    const x = layer.centerX * width;
    const y = layer.centerY * height;
    const radius = Math.hypot(Math.max(x, width - x), Math.max(y, height - y));
    gradient = context.createRadialGradient(x, y, 0, x, y, radius);
  } else {
    // A CSS angle: 0 runs bottom to top, clockwise; the line spans the box.
    const angle = (layer.angleDeg * Math.PI) / 180;
    const [dx, dy] = [Math.sin(angle), -Math.cos(angle)];
    const half = (Math.abs(width * dx) + Math.abs(height * dy)) / 2;
    gradient = context.createLinearGradient(
      width / 2 - dx * half,
      height / 2 - dy * half,
      width / 2 + dx * half,
      height / 2 + dy * half,
    );
  }
  for (const stop of layer.stops)
    gradient.addColorStop(Math.min(1, Math.max(0, stop.position)), stop.color);
  context.fillStyle = gradient;
  context.fillRect(0, 0, width, height);
}

/**
 * Fill the rays of `raysPath` turned as `scene-vfx-spin` has turned them at
 * `time` seconds. The throb (`scene-vfx-throb`) is not drawn.
 */
function paintRays(
  context: CanvasRenderingContext2D,
  layer: SceneBackgroundRaysScreen,
  width: number,
  height: number,
  time: number,
): void {
  const period = Math.abs(layer.turnSeconds);
  const turned = period > 0 ? (time % period) / period : 0;
  context.save();
  context.translate(layer.centerX * width, layer.centerY * height);
  context.rotate((layer.turnSeconds < 0 ? 1 - turned : turned) * Math.PI * 2);
  // The path's −1…1 square covers twice the view's diagonal.
  const scale = Math.hypot(width, height);
  context.scale(scale, scale);
  context.globalAlpha = layer.opacity;
  context.fillStyle = layer.color;
  context.fill(new Path2D(raysPath(layer)));
  context.restore();
}

/**
 * Paint the open Scene's gradient and rays at `time` seconds on a canvas,
 * over the stage backdrop, without the DOM layers. Returns the PNG.
 */
function paintSceneTrial(time: number) {
  if (stageEntry?.kind !== "background_layers")
    throw new Error("No background Scene is open.");
  const started = performance.now();
  const { width, height } = stageSize;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d", { willReadFrequently: true })!;
  context.fillStyle = TILE_BACKDROP;
  context.fillRect(0, 0, width, height);
  const { gradient, screen } = stageEntry;
  if (gradient?.enabled && gradient.stops.length >= 2)
    paintGradient(context, gradient, width, height);
  if (screen?.enabled && screen.kind === "rays" && screen.opacity > 0)
    paintRays(context, screen, width, height, time);
  context.getImageData(0, 0, width, height);
  return {
    ms: performance.now() - started,
    dataUrl: canvas.toDataURL("image/png"),
  };
}

declare global {
  interface Window {
    openSceneTrial: typeof openSceneTrial;
    seekSceneTrial: typeof seekSceneTrial;
    snapshotSceneTrial: typeof snapshotSceneTrial;
    closeSceneTrial: typeof closeSceneTrial;
    drawSvgTrial: typeof drawSvgTrial;
    paintSceneTrial: typeof paintSceneTrial;
    sceneTrialViolations: string[];
    sceneTrialReady: boolean;
  }
}

window.openSceneTrial = openSceneTrial;
window.seekSceneTrial = seekSceneTrial;
window.snapshotSceneTrial = snapshotSceneTrial;
window.closeSceneTrial = closeSceneTrial;
window.drawSvgTrial = drawSvgTrial;
window.paintSceneTrial = paintSceneTrial;
window.sceneTrialViolations = policyViolations;
window.sceneTrialReady = true;
