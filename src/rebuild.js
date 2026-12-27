import { features, prefersReducedMotion, watchMedia, now, requestFrame, cancelFrame } from "./compat.js";
import { createElement } from "./dom.js";
import { SWARM_COLORS, cursorShapeSVG, CURSOR_HOTSPOTS } from "./swarm.js";

const SVGNS = "http://www.w3.org/2000/svg";
const MEDIA = "img,svg,video,canvas,picture,iframe";

export const REBUILD_DEFAULTS = {
  selector: "[data-ca-rebuild]",
  once: false,
  threshold: 0.12,
  duration: 520,
  agents: 2,
  color: "#0d99ff",
  autoDark: "#111111",
  autoLight: "#ffdc58",
  colors: null,
  label: true,
  labelMinArea: 7000,
  stagger: 90,
  maxConcurrent: 2,
  typeText: true,
  typeSelector: null,
  charDelay: 16,
  maxTypeDuration: 1600,
  pen: true,
  guides: true,
  handles: true,
  names: true,
  speed: 1,
  gather: true,
  gatherDuration: 900,
  children: true,
  revealClass: "ca-built",
  rootMargin: "0px",
  respectReducedMotion: true,
};

function resolveOptions(options) {
  const input = options === undefined ? {} : options;
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Rebuild options must be an object");
  }
  for (const key of Object.keys(input)) {
    if (!(key in REBUILD_DEFAULTS)) throw new RangeError(`Unknown rebuild option "${key}"`);
  }
  const config = { ...REBUILD_DEFAULTS, ...input };
  if (typeof config.selector !== "string" || config.selector.length === 0) {
    throw new TypeError("Rebuild option selector must be a non-empty string");
  }
  if (typeof config.threshold !== "number" || config.threshold < 0 || config.threshold > 1) {
    throw new RangeError("Rebuild option threshold must be a number between 0 and 1");
  }
  if (typeof config.color !== "string" || config.color.length === 0) {
    throw new TypeError("Rebuild option color must be a CSS colour string or \"auto\"");
  }
  if (typeof config.autoDark !== "string" || typeof config.autoLight !== "string") {
    throw new TypeError("Rebuild options autoDark and autoLight must be CSS colour strings");
  }
  if (config.typeSelector !== null && (typeof config.typeSelector !== "string" || config.typeSelector.length === 0)) {
    throw new TypeError("Rebuild option typeSelector must be null or a non-empty string");
  }
  if (config.colors !== null && (!Array.isArray(config.colors) || config.colors.length === 0)) {
    throw new TypeError("Rebuild option colors must be a non-empty array");
  }
  config.labelMinArea = Math.max(0, Number(config.labelMinArea) || 0);
  config.duration = Math.max(120, Number(config.duration) || REBUILD_DEFAULTS.duration);
  config.stagger = Math.max(0, Number(config.stagger) || 0);
  config.charDelay = Math.max(4, Number(config.charDelay) || REBUILD_DEFAULTS.charDelay);
  config.maxTypeDuration = Math.max(200, Number(config.maxTypeDuration) || REBUILD_DEFAULTS.maxTypeDuration);
  config.agents = Math.min(8, Math.max(1, Math.round(Number(config.agents) || 1)));
  config.maxConcurrent = Math.max(1, Math.round(Number(config.maxConcurrent) || 1));
  config.speed = Math.min(3, Math.max(0.25, Number(config.speed) || 1));
  config.gatherDuration = Math.min(4000, Math.max(0, Number(config.gatherDuration) || 0));
  config.duration = config.duration / config.speed;
  config.charDelay = config.charDelay / config.speed;
  config.maxTypeDuration = config.maxTypeDuration / config.speed;
  return config;
}

const easeInOut = (t) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

function scrollOffsets() {
  return {
    x: window.pageXOffset || document.documentElement.scrollLeft || 0,
    y: window.pageYOffset || document.documentElement.scrollTop || 0,
  };
}

function toDocRect(rect) {
  const offset = scrollOffsets();
  const left = rect.left + offset.x;
  const top = rect.top + offset.y;
  return {
    left,
    top,
    right: left + rect.width,
    bottom: top + rect.height,
    width: rect.width,
    height: rect.height,
  };
}

function parseColor(value) {
  const match = value && value.match(/rgba?\(([^)]+)\)/);
  if (!match) return null;
  const parts = match[1].split(/[\s,/]+/).filter(Boolean).map(Number);
  if (parts.length < 3 || parts.some((n) => Number.isNaN(n))) return null;
  return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 };
}

function backgroundLuminance(element) {
  const view = element.ownerDocument && element.ownerDocument.defaultView;
  if (!view || typeof view.getComputedStyle !== "function") return 1;
  let node = element;
  while (node && node.nodeType === 1) {
    let value = null;
    try {
      value = view.getComputedStyle(node).backgroundColor;
    } catch (error) {
      value = null;
    }
    const parsed = parseColor(value);
    if (parsed && parsed.a > 0.1) {
      return (0.2126 * parsed.r + 0.7152 * parsed.g + 0.0722 * parsed.b) / 255;
    }
    node = node.parentElement;
  }
  return 1;
}

function collectText(root, selector, typeSelector, out, active) {
  for (let child = root.firstChild; child; child = child.nextSibling) {
    if (child.nodeType === 3) {
      if (active && child.nodeValue && child.nodeValue.trim()) out.push({ node: child, text: child.nodeValue });
    } else if (child.nodeType === 1) {
      const tag = child.tagName.toLowerCase();
      if (tag === "script" || tag === "style" || tag === "noscript" || tag === "svg") continue;
      if (child.classList.contains("ca-typing-caret")) continue;
      if (child !== root && typeof child.matches === "function" && child.matches(selector)) continue;
      let next = active;
      if (typeSelector && typeof child.matches === "function" && child.matches(typeSelector)) next = true;
      collectText(child, selector, typeSelector, out, next);
    }
  }
  return out;
}

export class Rebuild {
  constructor(options) {
    this.config = resolveOptions(options);
    this.palette = this.config.colors ? this.config.colors.slice() : SWARM_COLORS.slice();
    this.items = new Set();
    this.builds = new Map();
    this.queue = [];
    this.lastStart = 0;
    this.observer = null;
    this.frame = 0;
    this.reduced = this.config.respectReducedMotion && prefersReducedMotion();
    this.releaseMedia = watchMedia("(prefers-reduced-motion: reduce)", () => {
      this.reduced = this.config.respectReducedMotion && prefersReducedMotion();
      if (this.reduced) for (const element of this.items) this.finish(element);
    });
    this.layer = createElement("div", "ca-rebuild-layer", document.body);
    this.svg = document.createElementNS(SVGNS, "svg");
    this.svg.setAttribute("class", "ca-rebuild-outline");
    this.layer.appendChild(this.svg);
    this.sizeCanvas();
    if (features.intersectionObserver()) {
      this.observer = new window.IntersectionObserver((entries) => this.handle(entries), {
        rootMargin: this.config.rootMargin,
        threshold: this.config.threshold,
      });
    }
    this.scan();
    this.wake();
  }

  scan() {
    const found = document.querySelectorAll(this.config.selector);
    for (let index = 0; index < found.length; index++) {
      const element = found[index];
      if (this.items.has(element)) continue;
      this.items.add(element);
      if (!this.observer || this.reduced) this.finish(element);
      else this.observer.observe(element);
    }
    for (const element of [...this.items]) {
      if (element.isConnected) continue;
      if (this.observer) this.observer.unobserve(element);
      this.dequeue(element);
      this.abort(element);
      this.items.delete(element);
    }
  }

  handle(entries) {
    for (const entry of entries) {
      const element = entry.target;
      if (!this.items.has(element)) continue;
      if (this.reduced) {
        this.finish(element);
        continue;
      }
      if (entry.isIntersecting && entry.intersectionRatio >= this.config.threshold - 0.001) {
        this.begin(element);
      } else if (!entry.isIntersecting) {
        this.reset(element);
      }
    }
  }

  begin(element) {
    if (this.builds.has(element) || element.classList.contains(this.config.revealClass)) return;
    if (this.queue.some((job) => job.element === element)) return;
    this.queue.push({ element });
    this.pump();
  }

  pump() {
    while (this.queue.length > 0 && this.builds.size < this.config.maxConcurrent) {
      this.start(this.queue.shift().element);
    }
  }

  dequeue(element) {
    this.queue = this.queue.filter((job) => job.element !== element);
  }

  start(element) {
    const viewport = element.getBoundingClientRect();
    if (viewport.width < 4 || viewport.height < 4) {
      this.finish(element);
      return;
    }
    const rect = toDocRect(viewport);
    this.sizeCanvas();
    const color = this.config.color === "auto"
      ? backgroundLuminance(element) < 0.45
        ? this.config.autoLight
        : this.config.autoDark
      : this.config.color;
    const build = {
      element,
      rect,
      color,
      phase: this.config.gather && this.config.gatherDuration > 0 && !this.gathered ? "gather" : "box",
      start: Math.max(now(), this.lastStart + this.config.stagger),
      phaseStart: 0,
      typeDuration: 0,
      charIndex: 0,
      textNodes: this.config.typeText
        ? collectText(element, this.config.selector, this.config.typeSelector, [], this.config.typeSelector === null)
        : [],
      media: this.collectMedia(element),
      caret: null,
      cursors: [],
      rectEl: null,
      label: null,
      penRect: null,
      penCursor: null,
      guides: [],
      childEls: this.config.children ? [...element.children] : [],
      handles: [],
      finished: false,
      minHeight: element.style.minHeight,
    };
    build.gatherX = rect.left + rect.width / 2;
    build.gatherY = rect.top + rect.height / 2;
    build.typeDuration = clamp(build.textNodes.reduce((sum, entry) => sum + entry.text.length, 0) * this.config.charDelay, 260, this.config.maxTypeDuration);
    this.lastStart = build.start;
    element.style.minHeight = `${Math.round(viewport.height)}px`;
    for (const entry of build.textNodes) entry.node.nodeValue = "";
    for (const media of build.media) {
      media.classList.add("ca-build-anim", "ca-build-media");
    }
    element.classList.add("ca-building", this.config.revealClass);
    for (const child of build.childEls) child.classList.add("ca-build-child");
    const rectEl = document.createElementNS(SVGNS, "rect");
    rectEl.setAttribute("rx", "4");
    rectEl.style.fill = color;
    rectEl.style.stroke = color;
    rectEl.setAttribute("fill-opacity", "0");
    rectEl.setAttribute("x", String(rect.left));
    rectEl.setAttribute("y", String(rect.top));
    rectEl.setAttribute("width", "0");
    rectEl.setAttribute("height", "0");
    this.svg.appendChild(rectEl);
    build.rectEl = rectEl;
    for (let index = 0; index < this.config.agents; index++) build.cursors.push(this.makeCursor(rect, index));
    if (this.config.guides) {
      for (const [x1, y1, x2, y2] of [[rect.left, 0, rect.left, rect.bottom], [0, rect.top, rect.right, rect.top], [rect.right, 0, rect.right, rect.bottom], [0, rect.bottom, rect.right, rect.bottom]]) {
        const line = document.createElementNS(SVGNS, "line");
        line.setAttribute("x1", String(x1));
        line.setAttribute("y1", String(y1));
        line.setAttribute("x2", String(x2));
        line.setAttribute("y2", String(y2));
        line.setAttribute("class", "ca-rebuild-guide");
        line.style.stroke = color;
        this.svg.appendChild(line);
        build.guides.push(line);
      }
    }
    if (this.config.handles) {
      for (let index = 0; index < 8; index++) {
        const handle = document.createElementNS(SVGNS, "rect");
        handle.setAttribute("width", "7");
        handle.setAttribute("height", "7");
        handle.setAttribute("class", "ca-rebuild-handle");
        handle.style.stroke = color;
        this.svg.appendChild(handle);
        build.handles.push(handle);
      }
    }
    if (this.config.label && rect.width * rect.height >= this.config.labelMinArea) {
      const label = createElement("div", "ca-rebuild-label", this.layer);
      label.textContent = `${Math.round(rect.width)} × ${Math.round(rect.height)}`;
      label.style.background = color;
      label.style.opacity = "0";
      label.style.left = `${Math.round(rect.left + rect.width / 2)}px`;
      label.style.top = `${Math.round(rect.top + rect.height + 8)}px`;
      build.label = label;
    }
    this.builds.set(element, build);
    this.wake();
  }

  collectMedia(element) {
    const list = element.querySelectorAll(MEDIA);
    const media = [];
    for (let index = 0; index < list.length; index++) {
      const item = list[index];
      if (typeof item.closest === "function" && item.closest(this.config.selector) !== element) continue;
      media.push(item);
    }
    return media;
  }

  makeCursor(rect, index) {
    const color = this.palette[(Math.random() * this.palette.length) | 0];
    const shape = "cross";
    const element = createElement("div", "ca-rebuild-cursor", this.layer);
    const svg = document.createElementNS(SVGNS, "svg");
    svg.setAttribute("width", "28");
    svg.setAttribute("height", "28");
    svg.setAttribute("viewBox", "0 0 28 28");
    svg.innerHTML = cursorShapeSVG(shape, color);
    const [hx, hy] = CURSOR_HOTSPOTS[shape];
    svg.style.transform = `translate(${-hx}px,${-hy}px)`;
    element.appendChild(svg);
    if (this.config.names) {
      const tag = createElement("span", "ca-rebuild-name", element);
      tag.textContent = ["Rexx", "Elaina", "Muse", "Nova", "Kira", "Sora", "Luna", "Arka"][index % 8];
      tag.style.background = color;
    }
    return {
      element,
      toX: rect.right - index * 20,
      toY: rect.bottom - index * 14,
      outX: rect.right + 70,
      outY: rect.bottom + 60,
    };
  }

  ensureCaret(build) {
    if (build.caret) return;
    build.caret = createElement("span", "ca-typing-caret");
  }

  type(build, progress) {
    this.ensureCaret(build);
    const total = build.textNodes.reduce((sum, entry) => sum + entry.text.length, 0);
    build.charIndex = Math.min(total, Math.round(total * progress));
    let remaining = build.charIndex;
    let last = null;
    for (const entry of build.textNodes) {
      if (remaining <= 0) {
        entry.node.nodeValue = "";
        continue;
      }
      const take = Math.min(entry.text.length, remaining);
      entry.node.nodeValue = entry.text.slice(0, take);
      remaining -= take;
      if (take > 0) last = entry.node;
    }
    if (last && last.parentNode) last.parentNode.insertBefore(build.caret, last.nextSibling);
  }

  revealMedia(build) {
    for (const media of build.media) media.classList.remove("ca-build-media");
  }

  pointOnRect(box, distance) {
    const w = box.width;
    const h = box.height;
    const perimeter = 2 * (w + h);
    let d = ((distance % perimeter) + perimeter) % perimeter;
    if (d <= w) return { x: box.left + d, y: box.top };
    d -= w;
    if (d <= h) return { x: box.right, y: box.top + d };
    d -= h;
    if (d <= w) return { x: box.right - d, y: box.bottom };
    d -= w;
    return { x: box.left, y: box.bottom - d };
  }

  pen(build, progress) {
    if (!build.penTarget) {
      let best = null;
      let area = 0;
      for (const item of build.media) {
        const box = toDocRect(item.getBoundingClientRect());
        const next = box.width * box.height;
        if (box.width > 4 && box.height > 4 && next > area) {
          best = item;
          area = next;
        }
      }
      if (!best) return false;
      build.penTarget = best;
    }
    const target = build.penTarget;
    if (!build.penRect) {
      const box = toDocRect(target.getBoundingClientRect());
      const perimeter = 2 * (box.width + box.height);
      const rectEl = document.createElementNS(SVGNS, "rect");
      rectEl.style.stroke = build.color;
      rectEl.style.fill = "none";
      rectEl.setAttribute("stroke-width", "1.5");
      rectEl.setAttribute("x", String(box.left));
      rectEl.setAttribute("y", String(box.top));
      rectEl.setAttribute("width", String(box.width));
      rectEl.setAttribute("height", String(box.height));
      rectEl.setAttribute("stroke-dasharray", String(perimeter));
      rectEl.setAttribute("stroke-dashoffset", String(perimeter));
      this.svg.appendChild(rectEl);
      build.penRect = rectEl;
      const color = this.palette[(Math.random() * this.palette.length) | 0];
      const cursor = createElement("div", "ca-rebuild-cursor", this.layer);
      const svg = document.createElementNS(SVGNS, "svg");
      svg.setAttribute("width", "28");
      svg.setAttribute("height", "28");
      svg.setAttribute("viewBox", "0 0 28 28");
      svg.innerHTML = cursorShapeSVG("pen", color);
      svg.style.transform = `translate(${-CURSOR_HOTSPOTS.pen[0]}px,${-CURSOR_HOTSPOTS.pen[1]}px)`;
      cursor.appendChild(svg);
      build.penCursor = cursor;
      build.penBox = box;
      build.penPerimeter = perimeter;
    }
    const point = this.pointOnRect(build.penBox, progress * build.penPerimeter);
    build.penCursor.style.transform = `translate3d(${point.x.toFixed(1)}px,${point.y.toFixed(1)}px,0)`;
    build.penRect.setAttribute("stroke-dashoffset", String(build.penPerimeter * (1 - progress)));
    return true;
  }

  tick() {
    this.frame = 0;
    const t = now();
    let active = false;
    for (const [element, build] of this.builds) {
      if (build.finished) continue;
      if (build.phase === "gather") {
        const progress = clamp((t - build.start) / (this.config.gatherDuration / this.config.speed), 0, 1);
        const radius = 46 + Math.sin(progress * Math.PI) * 34;
        build.cursors.forEach((cursor, index) => {
          const angle = progress * Math.PI * 4 + (index / Math.max(1, build.cursors.length)) * Math.PI * 2;
          const x = build.gatherX + Math.cos(angle) * radius;
          const y = build.gatherY + Math.sin(angle) * radius * 0.72;
          cursor.element.style.transform = `translate3d(${x.toFixed(1)}px,${y.toFixed(1)}px,0) rotate(${Math.round(progress * 360)}deg)`;
          cursor.element.style.opacity = String(Math.min(1, progress * 3));
        });
        if (progress >= 1) {
          this.gathered = true;
          build.phase = "box";
          build.start = t;
          element.classList.add(this.config.revealClass);
          for (const cursor of build.cursors) cursor.element.style.opacity = "1";
        }
        active = true;
      } else if (build.phase === "box") {
        const progress = clamp((t - build.start) / this.config.duration, 0, 1);
        const eased = easeInOut(progress);
        const rect = build.rect;
        const growX = rect.left + rect.width * eased;
        const growY = rect.top + rect.height * eased;
        build.rectEl.setAttribute("width", String(Math.max(0, growX - rect.left)));
        build.rectEl.setAttribute("height", String(Math.max(0, growY - rect.top)));
        build.rectEl.setAttribute("fill-opacity", String(0.06 * eased));
        const lead = build.cursors[0];
        if (lead) lead.element.style.transform = `translate3d(${growX.toFixed(1)}px,${growY.toFixed(1)}px,0)`;
        for (let index = 1; index < build.cursors.length; index++) {
          const cursor = build.cursors[index];
          const x = growX - index * 20;
          const y = growY - index * 14;
          cursor.element.style.transform = `translate3d(${x.toFixed(1)}px,${y.toFixed(1)}px,0)`;
        }
        if (build.label) {
          build.label.style.opacity = String(eased);
          build.label.textContent = `${Math.round(rect.width * eased)} × ${Math.round(rect.height * eased)}`;
          build.label.style.left = `${growX.toFixed(1)}px`;
          build.label.style.top = `${Math.round(growY + 10)}px`;
        }
        const points = [[rect.left, rect.top], [(rect.left + growX) / 2, rect.top], [growX, rect.top], [growX, (rect.top + growY) / 2], [growX, growY], [(rect.left + growX) / 2, growY], [rect.left, growY], [rect.left, (rect.top + growY) / 2]];
        build.handles.forEach((handle, index) => {
          handle.setAttribute("x", String(points[index][0] - 3.5));
          handle.setAttribute("y", String(points[index][1] - 3.5));
          handle.setAttribute("opacity", String(eased));
        });
        for (const guide of build.guides) guide.setAttribute("opacity", String(0.45 * eased));
        if (progress >= 1) {
          element.classList.add(this.config.revealClass);
          for (const child of build.childEls) child.classList.add("ca-build-child-on");
          if (build.textNodes.length > 0) {
            for (const child of build.childEls) child.classList.remove("ca-build-child-on");
            build.phase = "type";
            build.phaseStart = t;
          } else {
            build.phase = this.config.pen && build.media.length > 0 ? "pen" : "exit";
            build.phaseStart = t;
          }
        }
        active = true;
      } else if (build.phase === "type") {
        const progress = clamp((t - build.phaseStart) / build.typeDuration, 0, 1);
        const shown = Math.ceil(build.childEls.length * progress);
        build.childEls.forEach((child, index) => child.classList.toggle("ca-build-child-on", index < shown));
        this.type(build, progress);
        const lead = build.cursors[0];
        if (lead && build.caret && build.caret.parentNode) {
          const caretRect = build.caret.getBoundingClientRect();
          const offset = scrollOffsets();
          lead.element.style.transform = `translate3d(${(caretRect.left + offset.x).toFixed(1)}px,${(caretRect.top + offset.y).toFixed(1)}px,0)`;
        }
        if (progress >= 1) {
          if (build.caret) {
            build.caret.remove();
            build.caret = null;
          }
          build.phase = this.config.pen && build.media.length > 0 ? "pen" : "exit";
          build.phaseStart = t;
        }
        active = true;
      } else if (build.phase === "pen") {
        const progress = clamp((t - build.phaseStart) / 320, 0, 1);
        const drew = this.pen(build, progress);
        if (!drew) {
          this.revealMedia(build);
          build.phase = "exit";
          build.phaseStart = t;
        } else if (progress >= 1) {
          this.revealMedia(build);
          if (build.penCursor) build.penCursor.style.opacity = "0";
          build.phase = "exit";
          build.phaseStart = t;
        }
        active = true;
      } else if (build.phase === "exit") {
        const progress = clamp((t - build.phaseStart) / 380, 0, 1);
        for (const cursor of build.cursors) {
          const x = cursor.toX + (cursor.outX - cursor.toX) * progress;
          const y = cursor.toY + (cursor.outY - cursor.toY) * progress;
          cursor.element.style.transform = `translate3d(${x.toFixed(1)}px,${y.toFixed(1)}px,0)`;
          cursor.element.style.opacity = String(1 - progress);
        }
        build.rectEl.setAttribute("fill-opacity", String(0.06 * (1 - progress)));
        build.rectEl.setAttribute("stroke-opacity", String(1 - progress));
        if (build.penRect) build.penRect.setAttribute("stroke-opacity", String(1 - progress));
        if (build.label) build.label.style.opacity = String(1 - progress);
        for (const guide of build.guides) guide.setAttribute("opacity", String(0.45 * (1 - progress)));
        for (const handle of build.handles) handle.setAttribute("opacity", String(1 - progress));
        if (progress >= 1) {
          build.finished = true;
          this.clearBuild(build);
        }
        active = true;
      }
    }
    if (active) this.wake();
  }

  clearBuild(build) {
    for (const cursor of build.cursors) cursor.element.remove();
    if (build.caret) build.caret.remove();
    if (build.label) build.label.remove();
    if (build.rectEl) build.rectEl.remove();
    if (build.penRect) build.penRect.remove();
    if (build.penCursor) build.penCursor.remove();
    for (const guide of build.guides) guide.remove();
    for (const handle of build.handles) handle.remove();
    for (const entry of build.textNodes) entry.node.nodeValue = entry.text;
    build.element.style.minHeight = build.minHeight;
    build.element.classList.remove("ca-building");
    for (const child of build.childEls) child.classList.remove("ca-build-child", "ca-build-child-on");
    for (const media of build.media) media.classList.remove("ca-build-media", "ca-build-anim");
    this.builds.delete(build.element);
    this.pump();
  }

  abort(element) {
    const build = this.builds.get(element);
    if (build) this.clearBuild(build);
  }

  finish(element) {
    this.dequeue(element);
    this.abort(element);
    element.classList.add(this.config.revealClass);
  }

  reset(element) {
    this.dequeue(element);
    this.abort(element);
    if (this.config.once) return;
    element.classList.remove(this.config.revealClass);
  }

  wake() {
    if (!this.frame) this.frame = requestFrame(() => this.tick());
  }

  sizeCanvas() {
    const time = now();
    if (this.canvasAt && time - this.canvasAt < 300) return;
    this.canvasAt = time;
    const width = Math.max(document.documentElement.scrollWidth, window.innerWidth || 0);
    const height = Math.max(document.documentElement.scrollHeight, window.innerHeight || 0);
    this.svg.setAttribute("width", String(width));
    this.svg.setAttribute("height", String(height));
  }

  refresh() {
    this.sizeCanvas();
    this.scan();
    this.wake();
  }

  destroy() {
    if (this.observer) this.observer.disconnect();
    this.observer = null;
    if (this.releaseMedia) this.releaseMedia();
    this.releaseMedia = null;
    if (this.frame) cancelFrame(this.frame);
    this.frame = 0;
    for (const build of [...this.builds.values()]) this.clearBuild(build);
    for (const element of this.items) element.classList.remove(this.config.revealClass);
    this.items.clear();
    this.queue = [];
    this.layer.remove();
  }
}
