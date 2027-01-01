// The confetti of the celebration: gold sparks for the letters, the 3-2-1 digits, then
// cannons, streamers, fireworks and a long rain, drawn over the whole screen.
// Adapted from the ~/GitHub/confetti app (Resources/celebration.js).

export type ShowSound = "beep" | "crash" | "cheer" | "fanfare" | "cannon" | "boom1" | "boom2" | "crackle";

type Particle = {
  x: number; y: number; vx: number; vy: number;
  rot: number; vr: number; w: number; h: number;
  color: string; spark: boolean; life: number; max: number;
  /** Gravity. */ g: number;
  /** Air on the way across. */ drag: number;
  /** The speed it flutters down at once it falls. */ term: number;
  /** Twinkles in place. */ tw: number;
  /** Drifts side to side. */ sway: number;
  /** Size of a spark. */ k: number;
  /** Length of a streamer. */ ribbon: number;
};
type Flash = { x: number; y: number; t: number; r: number; whole: boolean; gold: boolean };
type Digit = { start: number; size: number; y: number; sprite: HTMLCanvasElement; side: number };
type Firework = "peony" | "ring" | "willow" | "crossette";

const CONFETTI = ["#a394ff", "#62d6ac", "#ffb86b", "#ff8fc7", "#9db0ff", "#ffffff"];
const GOLD = ["#ffd94a", "#ffe98a", "#f5b700", "#fff4c2", "#ffc61a"];
const MAX_PARTICLES = 8000;
const SIZE = 1.45;
/** Seconds of falling confetti; the last pieces land about 4 s later. */
const RAIN_SECONDS = 11;
const TAU = Math.PI * 2;

const rand = (from: number, to: number) => from + Math.random() * (to - from);
const pick = (list: string[] = CONFETTI) => list[Math.floor(Math.random() * list.length)];
const easeOutBack = (p: number) => 1 + 2.9 * (p - 1) ** 3 + 1.9 * (p - 1) ** 2;

function newCanvas(w: number, h: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const c = document.createElement("canvas");
  c.width = Math.ceil(w);
  c.height = Math.ceil(h);
  return [c, c.getContext("2d")!];
}

export class ConfettiShow {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private onSound: (name: ShowSound) => void;
  private W = 0;
  private H = 0;
  private dpr = 1;
  private particles: Particle[] = [];
  private flashes: Flash[] = [];
  private timeline: Array<{ at: number; run: () => void }> = [];
  private digit: Digit | null = null;
  private sparkSprites = new Map<string, HTMLCanvasElement>();
  private t = 0;
  private last = 0;
  private raf = 0;
  private rainUntil = 0;
  private booms = 0;

  constructor(canvas: HTMLCanvasElement, onSound: (name: ShowSound) => void) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d")!;
    this.onSound = onSound;
    this.resize();
  }

  /** Matches the canvas to the size it has on the page. */
  resize() {
    this.W = this.canvas.clientWidth;
    this.H = this.canvas.clientHeight;
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.canvas.width = Math.round(this.W * this.dpr);
    this.canvas.height = Math.round(this.H * this.dpr);
    this.sparkSprites.clear();
  }

  // ---- the moments of the show ----

  /** A letter lighting up at (x, y): a small pop of gold sparks, then more that drop from it. */
  sparkle(x: number, y: number) {
    const spark = (vx: number, vy: number, max: number) =>
      this.add(x + rand(-11, 11), y + rand(-9, 9), vx, vy, max, {
        spark: true, g: 210, drag: 1.1, tw: rand(9, 18), vr: rand(-2.5, 2.5), k: rand(0.45, 1.05),
        color: Math.random() < 0.25 ? "#ffffff" : pick(GOLD),
      });
    for (let i = 0; i < 12; i++) {
      const a = Math.random() * TAU, v = rand(50, 140);
      spark(Math.cos(a) * v, Math.sin(a) * v - 30, rand(0.7, 1.4));
    }
    for (let i = 0; i < 12; i++) this.schedule(0.06 + i * 0.05, () => spark(rand(-17, 17), rand(15, 60), rand(0.9, 1.7)));
    this.go();
  }

  /** A big gold digit around (center, y), with a beep and a ring of glints. */
  count(n: number, y: number, size: number) {
    this.digit = { start: this.t, size, y, ...this.digitSprite(String(n), size) };
    this.onSound("beep");
    this.flash(this.W / 2, y, size * 0.9, false, true);
    for (let i = 0; i < 28; i++) {
      const a = (i / 28) * TAU, r = size * 0.42, v = size * rand(0.25, 0.45);
      this.add(this.W / 2 + Math.cos(a) * r, y + Math.sin(a) * r, Math.cos(a) * v, Math.sin(a) * v, rand(0.6, 0.9), {
        g: 0, drag: 2.5, tw: rand(10, 18), spark: true, vr: 0, color: pick(GOLD),
      });
    }
    this.go();
  }

  /** Zero: cannon after cannon and fireworks under a long rain of confetti, about 15 s in all. */
  burst() {
    const { W, H } = this;
    this.digit = null;
    for (const name of ["crash", "cheer", "fanfare"] as const) this.onSound(name);
    const cannons = (pieces: number, streamers: number) => {
      this.onSound("cannon");
      this.cannon(-1, pieces, streamers);
      this.cannon(1, pieces, streamers);
    };
    cannons(170, 14);
    this.flash(W / 2, H * 0.4, W, true, true);
    this.rainUntil = this.t + RAIN_SECONDS;
    const fireworks: Array<[number, Firework, number, number]> = [
      [0.12, "ring", 0.14, 0.2], [0.3, "peony", 0.88, 0.17], [0.5, "willow", 0.5, 0.09],
      [2.3, "peony", 0.85, 0.1], [3.3, "crossette", 0.15, 0.12], [4.3, "ring", 0.82, 0.22], [5.3, "willow", 0.3, 0.07],
      [6.3, "peony", 0.1, 0.24], [7.3, "ring", 0.6, 0.08], [8.3, "crossette", 0.88, 0.14], [9.3, "willow", 0.5, 0.07],
    ];
    for (const [at, kind, x, y] of fireworks) this.schedule(at, () => this.firework(W * x, H * y, kind));
    for (const at of [1.5, 3.4, 5.4, 7.4, 9.4]) this.schedule(at, () => cannons(120, 10));
    this.go();
  }

  /**
   * The confetti on screen right now, for the photo: the square of `side` around (x, y),
   * thinned out in the middle so it doesn't cover the face.
   */
  shoot(x: number, y: number, side: number, out: number): HTMLCanvasElement {
    const [c, g] = newCanvas(out, out);
    const d = this.dpr;
    g.drawImage(this.canvas, (x - side / 2) * d, (y - side / 2) * d, side * d, side * d, 0, 0, out, out);
    const clear = g.createRadialGradient(out / 2, out / 2, out * 0.17, out / 2, out / 2, out * 0.33);
    clear.addColorStop(0, "rgba(0,0,0,1)");
    clear.addColorStop(1, "rgba(0,0,0,0)");
    g.globalCompositeOperation = "destination-out";
    g.fillStyle = clear;
    g.fillRect(0, 0, out, out);
    return c;
  }

  stop() {
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.particles = [];
    this.flashes = [];
    this.timeline = [];
    this.digit = null;
    this.rainUntil = 0;
  }

  // ---- pieces ----

  private schedule(after: number, run: () => void) {
    this.timeline.push({ at: this.t + after, run });
  }

  private add(x: number, y: number, vx: number, vy: number, max: number, extra: Partial<Particle> = {}) {
    if (this.particles.length >= MAX_PARTICLES) return;
    this.particles.push({
      x, y, vx, vy, max, life: 0, rot: Math.random() * TAU, vr: rand(-7, 7),
      w: rand(3, 7) * SIZE, h: rand(5, 12) * SIZE, color: pick(), spark: Math.random() < 0.25,
      g: 820, drag: 1.6, term: 0, tw: 0, sway: 0, k: 1, ribbon: 0, ...extra,
    });
  }

  private flash(x: number, y: number, r: number, whole = false, gold = false) {
    this.flashes.push({ x, y, t: this.t, r, whole, gold });
  }

  private firework(x: number, y: number, kind: Firework) {
    const s = Math.max(0.8, Math.min(this.W, this.H) / 900), color = pick();
    this.onSound(++this.booms % 2 ? "boom1" : "boom2");
    if (kind === "peony") this.ball(x, y, 130 * s, 560 * s, color);
    else if (kind === "ring") {
      const n = Math.round(90 * s), turn = Math.random() * TAU;
      for (let i = 0; i < n; i++) {
        const a = turn + (i / n) * TAU, v = 430 * s * rand(0.95, 1.05);
        this.add(x, y, Math.cos(a) * v, Math.sin(a) * v, rand(1.2, 1.7), { spark: true, g: 260, color });
      }
      this.ball(x, y, n * 0.3, 172 * s, color);
    } else if (kind === "willow") {
      // gold sparks that droop and hang
      for (let i = 0; i < 120 * s; i++) {
        const a = Math.random() * TAU, v = 380 * s * rand(0.5, 1);
        this.add(x, y, Math.cos(a) * v, Math.sin(a) * v - 60, rand(2.2, 3.4), {
          spark: true, g: 140, drag: 1.1, tw: rand(10, 18), color: pick(GOLD),
        });
      }
      this.flash(x, y, 90 + 114 * s, false, true);
      this.schedule(0.25, () => this.onSound("crackle"));
    } else {
      // a burst whose pieces split again into small bursts
      this.ball(x, y, 40, 336 * s, color);
      const turn = Math.random() * TAU, r = 179 * s;
      this.schedule(0.42, () => {
        for (let k = 0; k < 5; k++) {
          const a = turn + (k / 5) * TAU;
          this.ball(x + Math.cos(a) * r, y + Math.sin(a) * r + 30, 28, 252 * s, color);
        }
        this.onSound("crackle");
      });
    }
  }

  private ball(x: number, y: number, n: number, speed: number, color: string) {
    for (let i = 0; i < n; i++) {
      const a = Math.random() * TAU, v = speed * rand(0.35, 1.15);
      this.add(x, y, Math.cos(a) * v, Math.sin(a) * v - 100, rand(1, 2.3), {
        spark: Math.random() < 0.45, color: Math.random() < 0.6 ? color : pick(),
      });
    }
    this.flash(x, y, 60 + speed * 0.3);
  }

  /** From a bottom corner; side -1: left, 1: right. */
  private cannon(side: number, pieces: number, streamers: number) {
    const x0 = side < 0 ? -10 : this.W + 10, y0 = this.H + 10, sx = this.W / 1600, sy = this.H / 1000;
    for (let i = 0; i < pieces; i++)
      this.add(x0, y0, -side * rand(300, 1200) * sx, -rand(1000, 1750) * sy, rand(3.5, 6), {
        drag: 1.3, term: rand(140, 300), sway: rand(25, 70), spark: Math.random() < 0.12,
      });
    for (let i = 0; i < streamers; i++)
      this.add(x0, y0, -side * rand(250, 1050) * sx, -rand(1100, 1800) * sy, rand(4, 6), {
        ribbon: rand(26, 52), spark: false, drag: 1.2, term: rand(110, 190), sway: 20, vr: rand(-2, 2),
      });
    this.flash(side < 0 ? 0 : this.W, this.H, 180);
  }

  // ---- drawn once, then copied ----

  /** A four-point spark. */
  private sparkSprite(color: string) {
    let c = this.sparkSprites.get(color);
    if (c) return c;
    const o = 5 * SIZE, n = 1.6 * SIZE, d = this.dpr;
    const [canvas, g] = newCanvas(o * 2 * d, o * 2 * d);
    c = canvas;
    g.setTransform(d, 0, 0, d, o * d, o * d);
    g.fillStyle = color;
    g.beginPath();
    for (let i = 0; i < 4; i++) {
      const a = (i * Math.PI) / 2;
      g.lineTo(Math.cos(a) * o, Math.sin(a) * o);
      g.lineTo(Math.cos(a + 0.785) * n, Math.sin(a + 0.785) * n);
    }
    g.fill();
    this.sparkSprites.set(color, c);
    return c;
  }

  private digitSprite(ch: string, size: number) {
    const side = size * 2.2, mid = side / 2;
    const draw = (res: number): [HTMLCanvasElement, CanvasRenderingContext2D] => {
      const [c, g] = newCanvas(side * res, side * res);
      g.setTransform(res, 0, 0, res, mid * res, mid * res);
      g.font = `800 ${size}px "Avenir Next", "SF Pro Display", -apple-system, system-ui, sans-serif`;
      g.textAlign = "center";
      g.textBaseline = "middle";
      g.lineJoin = "round";
      g.lineWidth = size * 0.07;
      g.strokeStyle = "rgba(110,62,0,0.75)";
      return [c, g];
    };
    const [sprite, g] = draw(this.dpr);
    // Safari draws big blurs far too wide, so the glow is blurred small and scaled up.
    const res = Math.min(this.dpr, 60 / (size * 0.22));
    const [glow, gg] = draw(res);
    gg.shadowColor = "rgba(255,190,40,0.9)";
    gg.shadowBlur = size * 0.22 * res;
    gg.shadowOffsetX = glow.width * 2; // only the glow lands on the canvas, not the digit
    gg.strokeText(ch, (-glow.width * 2) / res, 0);
    g.drawImage(glow, -mid, -mid, side, side);
    g.strokeText(ch, 0, 0);
    const gold = g.createLinearGradient(0, -size * 0.45, 0, size * 0.45);
    for (const [at, color] of [[0, "#fffbe0"], [0.3, "#ffdd55"], [0.55, "#f0a500"], [0.78, "#ffe484"], [1, "#c88600"]] as const)
      gold.addColorStop(at, color);
    g.fillStyle = gold;
    g.fillText(ch, 0, 0);
    return { sprite, side };
  }

  // ---- the loop: runs only while there is something to draw ----

  private go() {
    if (this.raf) return;
    this.last = performance.now();
    this.raf = requestAnimationFrame(this.frame);
  }

  private frame = (now: number) => {
    // Slow frames are made up in small steps, so the show keeps up with the sounds and the photo.
    let behind = Math.min(1, (now - this.last) / 1000);
    this.last = now;
    while (behind > 0) {
      this.step(Math.min(0.05, behind));
      behind -= 0.05;
    }
    this.draw();
    const over = !this.timeline.length && !this.particles.length && !this.flashes.length && !this.digit && this.t >= this.rainUntil;
    this.raf = over ? 0 : requestAnimationFrame(this.frame);
  };

  private step(dt: number) {
    this.t += dt;
    const due = this.timeline.filter((e) => e.at <= this.t);
    if (due.length) {
      this.timeline = this.timeline.filter((e) => e.at > this.t);
      for (const e of due) e.run();
    }
    if (this.t < this.rainUntil) {
      for (let i = 0; i < Math.floor((630 * this.W * dt) / 1440 + Math.random()); i++)
        this.add(Math.random() * this.W, -20, rand(-30, 30), rand(60, 200), rand(3.5, 5.5), {
          g: 160, sway: rand(30, 80), vr: rand(-4, 4), color: Math.random() < 0.45 ? pick(GOLD) : pick(),
        });
    }
    for (const p of this.particles) {
      p.life += dt;
      p.vy += p.g * dt;
      p.vx *= 1 - p.drag * dt;
      p.vy *= 1 - p.drag * 0.375 * dt;
      if (p.term && p.vy > p.term) p.vy += (p.term - p.vy) * Math.min(1, 5 * dt); // flutters once it falls
      const swaying = p.sway && (!p.term || p.vy > 0);
      p.x += p.vx * dt + (swaying ? Math.sin(p.life * 3 + p.rot) * p.sway * dt : 0);
      p.y += p.vy * dt;
      p.rot += p.vr * dt;
    }
    this.particles = this.particles.filter((p) => p.life < p.max && p.y <= this.H + 60);
    this.flashes = this.flashes.filter((f) => this.t - f.t <= (f.whole ? 0.7 : 0.35));
  }

  private draw() {
    const { ctx, dpr: d, t } = this;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);

    ctx.setTransform(d, 0, 0, d, 0, 0);
    for (const f of this.flashes) {
      const a = (f.whole ? 0.35 : 0.55) * (1 - (t - f.t) / (f.whole ? 0.7 : 0.35));
      const tint = f.gold ? "255,200,70" : "163,148,255";
      const g = ctx.createRadialGradient(f.x, f.y, 0, f.x, f.y, f.r);
      g.addColorStop(0, `rgba(255,255,255,${a})`);
      g.addColorStop(0.3, `rgba(${tint},${a * 0.6})`);
      g.addColorStop(1, `rgba(${tint},0)`);
      ctx.fillStyle = g;
      ctx.fillRect(f.x - f.r, f.y - f.r, f.r * 2, f.r * 2);
    }

    ctx.lineCap = "round";
    ctx.lineWidth = 3;
    for (const p of this.particles) {
      ctx.globalAlpha =
        Math.max(0, Math.min(1, (p.max - p.life) / 0.35)) * (p.tw ? 0.55 + 0.45 * Math.sin(p.life * p.tw + p.rot) : 1);
      const c = Math.cos(p.rot) * d, s = Math.sin(p.rot) * d;
      ctx.setTransform(c, s, -s, c, p.x * d, p.y * d);
      if (p.ribbon) {
        ctx.strokeStyle = p.color;
        ctx.beginPath();
        for (let k = 0; k <= 6; k++) ctx.lineTo((k * p.ribbon) / 6 - p.ribbon / 2, Math.sin(k * 1.3 + p.life * 9) * 5);
        ctx.stroke();
      } else if (p.spark) {
        const o = 5 * SIZE * p.k;
        ctx.drawImage(this.sparkSprite(p.color), -o, -o, o * 2, o * 2);
      } else {
        ctx.fillStyle = p.color;
        ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h * Math.abs(Math.cos(p.rot * 1.3)) + 1);
      }
    }
    this.drawDigit();
  }

  private drawDigit() {
    const c = this.digit;
    if (!c) return;
    const { ctx, dpr: d } = this, x = this.W / 2, age = this.t - c.start, life = 0.92;
    if (age >= life) {
      this.digit = null;
      return;
    }
    // a gold ring spreading out, and the digit popping in, then slowly growing
    ctx.setTransform(d, 0, 0, d, 0, 0);
    ctx.globalAlpha = 0.55 * (1 - age / life);
    ctx.strokeStyle = "#ffd94a";
    ctx.lineWidth = Math.max(2, c.size * 0.02) * (1 - age / life);
    ctx.beginPath();
    ctx.arc(x, c.y, c.size * (0.5 + age * 0.9), 0, TAU);
    ctx.stroke();
    const s = age < 0.38 ? Math.max(0.01, easeOutBack(age / 0.38)) : 1 + (age - 0.38) * 0.12;
    ctx.setTransform(d * s, 0, 0, d * s, x * d, c.y * d);
    ctx.globalAlpha = Math.min(1, age / 0.08) * Math.min(1, (life - age) / 0.22);
    ctx.drawImage(c.sprite, -c.side / 2, -c.side / 2, c.side, c.side);
  }
}
