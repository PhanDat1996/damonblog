'use client';

// Client wrapper so the globe (and its ~43 KB land mask) loads in its own chunk,
// after hydration and never on the server. ssr:false requires a Client Component.

import dynamic from 'next/dynamic';
import type { GlobeTopic } from './GlobeSection';

const GlobeCanvas = dynamic(() => import('./GlobeCanvas'), { ssr: false });

export default function GlobeCanvasLazy({ topics }: { topics: GlobeTopic[] }) {
  return <GlobeCanvas topics={topics} />;
}
