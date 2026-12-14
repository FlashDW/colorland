const base = { width: 20, height: 20, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const };

export const IconLocate = () => (
  <svg {...base}><circle cx="12" cy="12" r="7" /><circle cx="12" cy="12" r="2" fill="currentColor" /><path d="M12 2v3M12 19v3M2 12h3M19 12h3" /></svg>
);
export const IconBoard = () => (
  <svg {...base}><path d="M6 20V11M12 20V4M18 20v-6" /></svg>
);
export const IconHelp = () => (
  <svg {...base}><circle cx="12" cy="12" r="9" /><path d="M9.6 9.3a2.5 2.5 0 0 1 4.85.8c0 1.7-2.45 2.2-2.45 3.9" /><circle cx="12" cy="17.1" r="0.6" fill="currentColor" /></svg>
);
export const IconClose = () => (
  <svg {...base}><path d="M6 6l12 12M18 6L6 18" /></svg>
);
export const Logo = ({ size = 18 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 3 3" shapeRendering="crispEdges" aria-hidden>
    <rect width="3" height="3" fill="#fff" />
    <rect width="1" height="1" fill="#e53935" />
    <rect x="2" width="1" height="1" fill="#f2c200" />
    <rect x="1" y="1" width="1" height="1" fill="#1a1a1a" />
    <rect y="2" width="1" height="1" fill="#2e9d48" />
    <rect x="2" y="2" width="1" height="1" fill="#1e6fe5" />
  </svg>
);
export const IconReplay = () => (
  <svg {...base}><path d="M3 12a9 9 0 1 0 3-6.7L3 8" /><path d="M3 3v5h5" /><path d="M12 7v5l3 2" /></svg>
);
export const IconPlay = () => (
  <svg {...base}><path d="M7 4.5v15l12-7.5z" fill="currentColor" /></svg>
);
export const IconPause = () => (
  <svg {...base}><path d="M8 5v14M16 5v14" strokeWidth={3} /></svg>
);
export const IconRefresh = () => (
  <svg {...base}><path d="M20 11a8 8 0 0 0-14.3-4.9L4 8" /><path d="M4 3v5h5" /><path d="M4 13a8 8 0 0 0 14.3 4.9L20 16" /><path d="M20 21v-5h-5" /></svg>
);
export const IconWalk = () => (
  <svg {...base}><circle cx="13" cy="4.5" r="1.8" fill="currentColor" /><path d="M9 21l2.5-6.5L14 17v4M10.5 9.5l2.5-2 2.5 3 3 1M11.5 14.5l1-5M9.5 12.5l1-3" /></svg>
);
export const IconStop = () => (
  <svg {...base}><rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" /></svg>
);
export const IconAlert = () => (
  <svg {...base} aria-hidden><path d="M12 3l9.5 17h-19z" /><path d="M12 10v4" /><circle cx="12" cy="17.2" r="0.6" fill="currentColor" /></svg>
);
