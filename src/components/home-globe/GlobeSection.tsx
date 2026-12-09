import Link from 'next/link';
import GlobeCanvasLazy from './GlobeCanvasLazy';

export interface GlobeTopic {
  slug: string;
  label: string;
  count: number;
  /** CSS variable holding the topic's HSL triple, e.g. --tag-green */
  colorVar: string;
}

const TOPIC_COLOR_VAR: Record<string, string> = {
  nginx: '--tag-green',
  linux: '--tag-yellow',
  security: '--tag-red',
  devops: '--tag-blue',
  tooling: '--tag-purple',
};

function StatBox({ value, label, className }: { value: number; label: string; className: string }) {
  return (
    <div
      className={`absolute z-10 hidden whitespace-nowrap border border-dashed border-green-400/50 bg-zinc-950/70 px-4 py-2.5 backdrop-blur-sm sm:block ${className}`}
    >
      <span aria-hidden="true" className="absolute -left-0.5 -top-0.5 h-2 w-2 border-l-2 border-t-2 border-green-400" />
      <span aria-hidden="true" className="absolute -bottom-0.5 -right-0.5 h-2 w-2 border-b-2 border-r-2 border-green-400" />
      <p className="font-display text-2xl font-bold tabular-nums text-white">{value}</p>
      <p className="font-mono text-[11px] uppercase tracking-wider text-green-400">{label}</p>
    </div>
  );
}

export default function GlobeSection({
  topics,
  stats,
}: {
  topics: { slug: string; label: string; count: number }[];
  stats: { value: number; label: string }[];
}) {
  const globeTopics: GlobeTopic[] = topics.map((t) => ({ ...t, colorVar: TOPIC_COLOR_VAR[t.slug] ?? '--accent' }));
  const statPos = ['left-[4%] top-[26%]', 'left-[9%] top-[58%]', 'right-[5%] top-[40%]'];

  return (
    <section aria-labelledby="globe-heading">
      <div className="text-center">
        <h2 id="globe-heading" className="font-display text-2xl font-bold text-white sm:text-3xl">
          <span className="mr-2 font-mono text-base text-green-400">#</span>
          From a terminal in Saigon
        </h2>
        <p className="mx-auto mt-3 max-w-xl font-sans text-zinc-400">
          Lab-tested fixes for Linux, NGINX and security. Each dot on the globe is a topic you can jump into.
        </p>
      </div>

      {/* Fixed aspect ratio so nothing shifts when the canvas loads */}
      <div className="relative mt-4 aspect-[4/3] overflow-hidden sm:aspect-[2/1]">
        <GlobeCanvasLazy topics={globeTopics} />
        {stats.slice(0, 3).map((s, i) => (
          <StatBox key={s.label} value={s.value} label={s.label} className={statPos[i]} />
        ))}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 bottom-0 h-40 bg-gradient-to-b from-transparent to-zinc-950"
        />
      </div>

      <nav aria-label="Topics" className="flex flex-wrap justify-center gap-x-6 gap-y-2 font-mono text-xs text-zinc-400">
        {globeTopics.map((t) => (
          <Link key={t.slug} href={`/blog/${t.slug}`} className="inline-flex items-center gap-2 transition-colors hover:text-white">
            <span className="h-2 w-2 rounded-full" style={{ background: `hsl(var(${t.colorVar}))` }} />
            {t.label}
            <span className="text-zinc-600">{t.count}</span>
          </Link>
        ))}
      </nav>
    </section>
  );
}
