'use client';

// Rotating dotted globe for the homepage. Canvas 2D, no dependencies.
// Land dots come from a bit mask (landMask.ts); colours come from the site's CSS
// variables, so a theme change in globals.css carries over.
//
// Each topic node links to its category page. The same links exist as plain HTML
// in GlobeSection, so the canvas is decorative for crawlers and screen readers.

import { useEffect, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { LAND_B64, MASK_W, MASK_H } from './landMask';
import type { GlobeTopic } from './GlobeSection';

const DEG = Math.PI / 180;
type Vec3 = [number, number, number];

const SAIGON: [number, number] = [106.7, 10.8];

// Where each topic's nodes sit. Positions are decorative, not reader locations.
const TOPIC_PLACES: Record<string, { icon: IconName; at: [number, number][] }> = {
  nginx: { icon: 'server', at: [[8.68, 50.11], [-122.4, 37.8]] },
  linux: { icon: 'terminal', at: [[24.94, 60.17], [139.7, 35.7]] },
  security: { icon: 'shield', at: [[-77.04, 38.9], [103.8, 1.35], [55.27, 25.2]] },
  devops: { icon: 'cloud', at: [[151.2, -33.9], [77.6, 12.97]] },
  tooling: { icon: 'wrench', at: [[-46.6, -23.5], [2.35, 48.86]] },
};

// Lucide icon paths (ISC licence), 24x24 viewBox
const ICON_PATHS = {
  pin: [
    'M20 10c0 4.993-5.539 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 16 0',
    'M15 10a3 3 0 1 1-6 0 3 3 0 0 1 6 0',
  ],
  server: [
    'M4 2h16a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2z',
    'M4 14h16a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2z',
    'M6 6h.01M6 18h.01',
  ],
  terminal: ['M4 17l6-6-6-6', 'M12 19h8'],
  shield: [
    'M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z',
    'M9 12l2 2 4-4',
  ],
  cloud: ['M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z'],
  wrench: [
    'M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z',
  ],
} as const;
type IconName = keyof typeof ICON_PATHS;

interface GlobeNode {
  v: Vec3;
  icon: IconName;
  color: string; // HSL triple from a CSS variable, e.g. "142 72% 55%"
  label: string;
  slug?: string;
  home?: boolean;
}

function toXYZ(lon: number, lat: number): Vec3 {
  const c = Math.cos(lat * DEG);
  return [c * Math.sin(lon * DEG), Math.sin(lat * DEG), c * Math.cos(lon * DEG)];
}

// Evenly spaced dots over the sphere, kept where the mask says land.
function buildDots(): Float32Array {
  const bits = Uint8Array.from(atob(LAND_B64), (c) => c.charCodeAt(0));
  const STEP = 0.9;
  const out: number[] = [];
  for (let lat = -90 + STEP / 2; lat < 90; lat += STEP) {
    const n = Math.max(1, Math.round((360 * Math.cos(lat * DEG)) / STEP));
    for (let i = 0; i < n; i++) {
      const lon = -180 + ((i + 0.5) * 360) / n;
      const px = Math.floor(((lon + 180) / 360) * MASK_W) % MASK_W;
      const py = Math.min(MASK_H - 1, Math.floor(((90 - lat) / 180) * MASK_H));
      const k = py * MASK_W + px;
      if ((bits[k >> 3] >> (k & 7)) & 1) out.push(...toXYZ(lon, lat));
    }
  }
  return new Float32Array(out);
}

// Great-circle arc from a to b, lifted off the surface by a sine bump.
function buildArc(a: Vec3, b: Vec3): number[][] {
  const ang = Math.acos(Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]));
  const peak = Math.min(0.22, Math.max(0.06, ang * 0.3));
  const pts: number[][] = [];
  const N = 72;
  for (let s = 0; s <= N; s++) {
    const u = s / N;
    const sa = Math.sin((1 - u) * ang) / Math.sin(ang);
    const sb = Math.sin(u * ang) / Math.sin(ang);
    pts.push([a[0] * sa + b[0] * sb, a[1] * sa + b[1] * sb, a[2] * sa + b[2] * sb, peak * Math.sin(Math.PI * u)]);
  }
  return pts;
}

export default function GlobeCanvas({ topics }: { topics: GlobeTopic[] }) {
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const router = useRouter();

  useEffect(() => {
    const stage = stageRef.current;
    const canvas = canvasRef.current;
    const tip = tipRef.current;
    const ctx = canvas?.getContext('2d');
    if (!stage || !canvas || !tip || !ctx) return;

    const rootStyle = getComputedStyle(document.documentElement);
    const v = (name: string) => rootStyle.getPropertyValue(name).trim();
    const hsl = (triple: string, a = 1) => `hsl(${triple} / ${a})`;
    const ACCENT = v('--accent');
    const BG = v('--background');
    const SURFACE = v('--surface');
    const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

    const dots = buildDots();
    const home: GlobeNode = { v: toXYZ(...SAIGON), icon: 'pin', color: ACCENT, label: 'Saigon: where the notes are written', home: true };
    const nodes: GlobeNode[] = [home];
    const arcs: { pts: number[][]; color: string; phase: number; speed: number }[] = [];
    topics.forEach((t) => {
      const place = TOPIC_PLACES[t.slug];
      if (!place) return;
      const color = v(t.colorVar);
      for (const ll of place.at) {
        const node: GlobeNode = { v: toXYZ(...ll), icon: place.icon, color, slug: t.slug, label: `${t.label} · ${t.count} posts →` };
        nodes.push(node);
        arcs.push({ pts: buildArc(home.v, node.v), color, phase: (arcs.length * 0.29) % 1, speed: 0.3 + (arcs.length % 3) * 0.06 });
      }
    });
    const icons = Object.fromEntries(
      Object.entries(ICON_PATHS).map(([k, ds]) => [k, ds.map((d) => new Path2D(d))]),
    ) as Record<IconName, Path2D[]>;

    const grid: Vec3[][] = [];
    for (let lon = -180; lon < 180; lon += 20) {
      const l: Vec3[] = [];
      for (let lat = -90; lat <= 90; lat += 3) l.push(toXYZ(lon, lat));
      grid.push(l);
    }
    for (let lat = -60; lat <= 60; lat += 20) {
      const l: Vec3[] = [];
      for (let lon = -180; lon <= 180; lon += 3) l.push(toXYZ(lon, lat));
      grid.push(l);
    }

    // View state. Saigon starts left of centre and drifts across.
    let rot = -SAIGON[0] - 30;
    let tilt = -14;
    let cr = 1, sr = 0, ct = 1, st = 0;
    let R = 1, CX = 0, CY = 0, SIZE = 0, dpr = 1;
    const tmp: Vec3 = [0, 0, 0];

    const project = (x: number, y: number, z: number, h: number, out: Vec3) => {
      const x1 = x * cr + z * sr;
      const z1 = -x * sr + z * cr;
      const y2 = y * ct - z1 * st;
      const k = R * (1 + h);
      out[0] = CX + x1 * k;
      out[1] = CY - y2 * k;
      out[2] = y * st + z1 * ct;
      return out;
    };

    // The stage has a fixed aspect ratio (no layout shift); the globe is sized to it
    // so only its top half shows, the rest fades into the page.
    const TOP = 40;
    const resize = () => {
      dpr = Math.min(2, window.devicePixelRatio || 1);
      const W = stage.clientWidth;
      const H = stage.clientHeight;
      R = Math.max(80, Math.min((H - TOP) / 1.12, W * 0.43));
      SIZE = Math.round(R * 2.9);
      CX = CY = SIZE / 2;
      canvas.width = canvas.height = Math.round(SIZE * dpr);
      canvas.style.width = canvas.style.height = `${SIZE}px`;
      canvas.style.top = `${TOP - (CY - R)}px`;
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(stage);

    // Drag to spin (with inertia), hover to pause and label, click to open the topic.
    const AUTO = reduceMotion ? 0 : 4; // degrees per second
    let vel = AUTO;
    let dragging = false, moved = 0, lastX = 0, lastY = 0, lastT = 0;
    let hot: GlobeNode | null = null;
    const screenPos = new Map<GlobeNode, [number, number, number]>();

    const hitTest = (e: PointerEvent) => {
      const b = canvas.getBoundingClientRect();
      const x = e.clientX - b.left, y = e.clientY - b.top;
      let best: GlobeNode | null = null, bd = Infinity;
      screenPos.forEach((p, n) => {
        const d = Math.hypot(p[0] - x, p[1] - y);
        if (d < p[2] + 4 && d < bd) { bd = d; best = n; }
      });
      return best as GlobeNode | null;
    };
    const onDown = (e: PointerEvent) => {
      dragging = true; moved = 0; lastX = e.clientX; lastY = e.clientY; lastT = performance.now();
      canvas.setPointerCapture(e.pointerId);
    };
    const onMove = (e: PointerEvent) => {
      if (dragging) {
        const now = performance.now(), k = 90 / R;
        const dx = e.clientX - lastX, dy = e.clientY - lastY;
        moved += Math.abs(dx) + Math.abs(dy);
        if (moved > 4) canvas.style.cursor = 'grabbing';
        rot += dx * k;
        tilt = Math.max(-40, Math.min(30, tilt + dy * k));
        vel = ((dx * k) / Math.max(1, now - lastT)) * 1000;
        lastX = e.clientX; lastY = e.clientY; lastT = now;
      }
      hot = dragging && moved > 4 ? null : hitTest(e);
      if (!dragging) canvas.style.cursor = hot?.slug ? 'pointer' : 'grab';
    };
    const onUp = (e: PointerEvent) => {
      dragging = false;
      canvas.style.cursor = 'grab';
      const n = moved <= 4 ? hitTest(e) : null;
      if (n?.slug) router.push(`/blog/${n.slug}`);
    };
    const onLeave = () => { hot = null; };
    canvas.addEventListener('pointerdown', onDown);
    canvas.addEventListener('pointermove', onMove);
    canvas.addEventListener('pointerup', onUp);
    canvas.addEventListener('pointercancel', onUp);
    canvas.addEventListener('pointerleave', onLeave);

    const polyline = (points: number[][], h = 0) => {
      let open = false;
      for (const p of points) {
        project(p[0], p[1], p[2], p.length > 3 ? p[3] : h, tmp);
        const dx = (tmp[0] - CX) / R, dy = (tmp[1] - CY) / R;
        if (tmp[2] > 0 || (dx * dx + dy * dy > 1 && tmp[2] > -0.25)) {
          if (open) ctx.lineTo(tmp[0], tmp[1]); else ctx.moveTo(tmp[0], tmp[1]);
          open = true;
        } else open = false;
      }
    };

    const drawNode = (n: GlobeNode, z: number, sx: number, sy: number, now: number) => {
      const a = Math.min(1, (z - 0.05) / 0.25);
      const base = Math.max(12, Math.min(20, R * 0.045)) * (n.home ? 1.2 : 1);
      const r = base * (0.75 + 0.25 * z) * (hot === n ? 1.15 : 1);
      screenPos.set(n, [sx, sy, r]);
      ctx.save();
      ctx.globalAlpha = a;
      ctx.translate(sx, sy);
      if (n.home && !reduceMotion) {
        const t = (now / 1800) % 1;
        ctx.beginPath();
        ctx.arc(0, 0, r * (1 + t * 1.6), 0, Math.PI * 2);
        ctx.strokeStyle = hsl(n.color, a * (1 - t) * 0.8);
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }
      ctx.beginPath();
      ctx.arc(0, 0, r, 0, Math.PI * 2);
      if (n.home || hot === n) {
        ctx.shadowColor = hsl(n.color);
        ctx.shadowBlur = 18;
        ctx.fillStyle = hsl(n.color);
        ctx.fill();
        ctx.shadowBlur = 0;
        ctx.strokeStyle = hsl(BG);
      } else {
        ctx.fillStyle = hsl(SURFACE);
        ctx.fill();
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = hsl(n.color);
        ctx.stroke();
      }
      const s = (r * 1.05) / 24;
      ctx.scale(s, s);
      ctx.translate(-12, -12);
      ctx.lineWidth = 2;
      ctx.lineCap = ctx.lineJoin = 'round';
      for (const p of icons[n.icon]) ctx.stroke(p);
      ctx.restore();
    };

    let raf = 0, running = false, prevT = performance.now();
    const BUCKETS = 8;

    const frame = (now: number) => {
      if (!running) return;
      const dt = Math.min(0.05, (now - prevT) / 1000);
      prevT = now;
      if (!dragging) {
        vel += (AUTO - vel) * Math.min(1, dt * 1.5);
        if (!hot) rot += vel * dt;
      }
      cr = Math.cos(rot * DEG); sr = Math.sin(rot * DEG);
      ct = Math.cos(tilt * DEG); st = Math.sin(tilt * DEG);

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, SIZE, SIZE);

      const glow = ctx.createRadialGradient(CX, CY, R * 0.92, CX, CY, R * 1.22);
      glow.addColorStop(0, hsl(ACCENT, 0.12));
      glow.addColorStop(1, hsl(ACCENT, 0));
      ctx.fillStyle = glow;
      ctx.fillRect(0, 0, SIZE, SIZE);
      ctx.beginPath();
      ctx.arc(CX, CY, R, 0, Math.PI * 2);
      ctx.fillStyle = hsl(BG);
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.1)';
      ctx.lineWidth = 1;
      ctx.stroke();

      ctx.beginPath();
      for (const l of grid) polyline(l);
      ctx.strokeStyle = 'rgba(255,255,255,0.05)';
      ctx.stroke();

      // Land dots, batched by brightness so each frame is a handful of fills.
      const paths = Array.from({ length: BUCKETS }, () => new Path2D());
      const dotSize = Math.max(1.6, R / 210);
      for (let i = 0; i < dots.length; i += 3) {
        project(dots[i], dots[i + 1], dots[i + 2], 0, tmp);
        const z = tmp[2];
        if (z <= 0) continue;
        const s = dotSize * (0.55 + 0.45 * z);
        paths[Math.min(BUCKETS - 1, (z * BUCKETS) | 0)].rect(tmp[0] - s / 2, tmp[1] - s / 2, s, s);
      }
      for (let b = 0; b < BUCKETS; b++) {
        ctx.fillStyle = hsl(ACCENT, 0.25 + 0.6 * ((b + 0.5) / BUCKETS));
        ctx.fill(paths[b]);
      }

      const t = now / 1000;
      ctx.lineCap = 'round';
      for (const arc of arcs) {
        ctx.beginPath();
        polyline(arc.pts);
        ctx.strokeStyle = hsl(arc.color, 0.4);
        ctx.lineWidth = 1.2;
        ctx.stroke();
        if (reduceMotion) continue;
        const n = arc.pts.length - 1;
        const head = Math.round(((t * arc.speed + arc.phase) % 1) * n);
        const tail = Math.max(0, head - Math.round(n * 0.2));
        ctx.beginPath();
        polyline(arc.pts.slice(tail, head + 1));
        ctx.strokeStyle = hsl(arc.color);
        ctx.lineWidth = 2.2;
        ctx.stroke();
      }

      screenPos.clear();
      nodes
        .map((n) => [n, project(n.v[0], n.v[1], n.v[2], 0.012, [0, 0, 0])] as const)
        .filter(([, p]) => p[2] > 0.05)
        .sort((a, b) => a[1][2] - b[1][2])
        .forEach(([n, p]) => drawNode(n, p[2], p[0], p[1], now));

      const hp = hot ? screenPos.get(hot) : undefined;
      if (hot && hp) {
        const cb = canvas.getBoundingClientRect(), sb = stage.getBoundingClientRect();
        tip.textContent = hot.label;
        tip.style.left = `${cb.left - sb.left + hp[0]}px`;
        tip.style.top = `${cb.top - sb.top + hp[1]}px`;
        tip.style.color = hsl(hot.color);
        tip.style.opacity = '1';
      } else tip.style.opacity = '0';

      raf = requestAnimationFrame(frame);
    };

    // Only animate while the section is on screen.
    const io = new IntersectionObserver(([entry]) => {
      const visible = entry.isIntersecting;
      if (visible && !running) {
        running = true;
        prevT = performance.now();
        raf = requestAnimationFrame(frame);
      } else if (!visible) {
        running = false;
        cancelAnimationFrame(raf);
      }
    });
    io.observe(stage);

    return () => {
      running = false;
      cancelAnimationFrame(raf);
      io.disconnect();
      ro.disconnect();
      canvas.removeEventListener('pointerdown', onDown);
      canvas.removeEventListener('pointermove', onMove);
      canvas.removeEventListener('pointerup', onUp);
      canvas.removeEventListener('pointercancel', onUp);
      canvas.removeEventListener('pointerleave', onLeave);
    };
  }, [topics, router]);

  return (
    <div ref={stageRef} className="absolute inset-0">
      <canvas
        ref={canvasRef}
        aria-hidden="true"
        className="absolute left-1/2 -translate-x-1/2 cursor-grab touch-pan-y"
      />
      <div
        ref={tipRef}
        aria-hidden="true"
        className="pointer-events-none absolute z-10 -translate-x-1/2 -translate-y-[calc(100%+18px)] whitespace-nowrap rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 font-mono text-xs opacity-0 transition-opacity duration-150"
      />
    </div>
  );
}
