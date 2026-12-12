const base = { width: 20, height: 20, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const };

export const IconLocate = () => (
  <svg {...base}><circle cx="12" cy="12" r="7" /><circle cx="12" cy="12" r="2" fill="currentColor" /><path d="M12 2v3M12 19v3M2 12h3M19 12h3" /></svg>
);
export const IconBoard = () => (
  <svg {...base}><path d="M6 20V11M12 20V4M18 20v-6" /></svg>
);
export const IconClose = () => (
  <svg {...base}><path d="M6 6l12 12M18 6L6 18" /></svg>
);
export const IconDrop = () => (
  <svg {...base} width={16} height={16}><path d="M12 3.5c-3.6 4.4-6 7.5-6 10.3a6 6 0 0 0 12 0c0-2.8-2.4-5.9-6-10.3z" fill="currentColor" stroke="rgba(0,0,0,0.3)" strokeWidth={1} /></svg>
);
export const IconPlus = () => (
  <svg {...base} width={16} height={16}><path d="M12 5v14M5 12h14" /></svg>
);
export const Logo = ({ size = 18 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 3 3" shapeRendering="crispEdges" aria-hidden>
    <rect width="3" height="3" fill="#fff" />
    <rect width="1" height="1" fill="#e53935" />
    <rect x="2" width="1" height="1" fill="#ffd635" />
    <rect x="1" y="1" width="1" height="1" fill="#1a1a1a" />
    <rect y="2" width="1" height="1" fill="#00a368" />
    <rect x="2" y="2" width="1" height="1" fill="#3690ea" />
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
export const IconUndo = () => (
  <svg {...base}><path d="M9 14L4 9l5-5" /><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" /></svg>
);
export const IconTrash = () => (
  <svg {...base}><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3" /></svg>
);
export const IconRefresh = () => (
  <svg {...base}><path d="M20 11a8 8 0 0 0-14.3-4.9L4 8" /><path d="M4 3v5h5" /><path d="M4 13a8 8 0 0 0 14.3 4.9L20 16" /><path d="M20 21v-5h-5" /></svg>
);
export const IconEraser = () => (
  <svg {...base} width={18} height={18}><path d="M8.5 19.5h11" /><path d="M4.6 14.6l9.2-9.2a2 2 0 0 1 2.8 0l2.8 2.8a2 2 0 0 1 0 2.8l-7.9 7.9a2 2 0 0 1-1.4.6H8.5a2 2 0 0 1-1.4-.6l-2.5-2.5a1.3 1.3 0 0 1 0-1.8z" /><path d="M9.5 9.7l5.6 5.6" /></svg>
);
export const IconPicker = () => (
  <svg {...base} width={18} height={18}><path d="M14.5 6.5l3 3" /><path d="M16.8 3.4a2.1 2.1 0 0 1 3 3l-2.3 2.3-3-3z" /><path d="M14.5 6.5L5.6 15.4a2 2 0 0 0-.5.9L4.3 19.7l3.4-.8a2 2 0 0 0 .9-.5l8.9-8.9" /></svg>
);
