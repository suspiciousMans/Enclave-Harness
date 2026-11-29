// Line icons drawn square: butt caps and mitred joins, to match the 2px-corner industrial style.
const s = { width: 16, height: 16, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.75, strokeLinecap: "square", strokeLinejoin: "miter" } as const;

export const Icon = {
  /** The Enclave mark: a solid block inside a bracket frame. */
  Mark: ({ size = 22 }: { size?: number }) => (
    <svg viewBox="0 0 24 24" width={size} height={size} aria-hidden="true">
      <rect x="2" y="2" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2.4" />
      <rect x="8" y="8" width="8" height="8" fill="currentColor" />
    </svg>
  ),
  Plus: () => (
    <svg {...s}>
      <path d="M12 5v14M5 12h14" />
    </svg>
  ),
  Gear: () => (
    <svg {...s}>
      <circle cx="12" cy="12" r="3" />
      <path d="M12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1" />
    </svg>
  ),
  Trash: () => (
    <svg {...s}>
      <path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13" />
    </svg>
  ),
  ArrowUp: () => (
    <svg {...s} strokeWidth={2}>
      <path d="M12 19V5M5 12l7-7 7 7" />
    </svg>
  ),
  ArrowRight: () => (
    <svg {...s}>
      <path d="M5 12h14M13 6l6 6-6 6" />
    </svg>
  ),
  Stop: () => (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor">
      <rect x="6" y="6" width="12" height="12" />
    </svg>
  ),
  Chevron: () => (
    <svg {...s} width={14} height={14}>
      <path d="M6 9l6 6 6-6" />
    </svg>
  ),
  Folder: () => (
    <svg {...s} width={14} height={14}>
      <path d="M3 6h7l2 2h9v11H3z" />
    </svg>
  ),
  X: () => (
    <svg {...s}>
      <path d="M6 6l12 12M18 6L6 18" />
    </svg>
  ),
  Moon: () => (
    <svg {...s}>
      <path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z" />
    </svg>
  ),
  Sun: () => (
    <svg {...s}>
      <rect x="8" y="8" width="8" height="8" />
      <path d="M12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M5 19l2-2M17 7l2-2" />
    </svg>
  ),
  Panel: () => (
    <svg {...s}>
      <rect x="3" y="4" width="18" height="16" />
      <path d="M15 4v16" />
    </svg>
  ),
  Clip: () => (
    <svg {...s}>
      <path d="M8 12V6a4 4 0 0 1 8 0v10a2.5 2.5 0 0 1-5 0V7" />
    </svg>
  ),
  File: () => (
    <svg {...s} width={14} height={14}>
      <path d="M6 3h8l4 4v14H6z" />
      <path d="M14 3v4h4" />
    </svg>
  ),
  Copy: () => (
    <svg {...s} width={14} height={14}>
      <rect x="8" y="8" width="12" height="12" />
      <path d="M4 16V4h12" />
    </svg>
  ),
};
