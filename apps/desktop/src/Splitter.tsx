import { useEffect, useRef, useState } from "react";

// A drag handle between two panes. The width lives in a CSS variable on <html>, so a drag moves the layout
// without re-rendering the app. It is saved per variable, restored on start, reset by a double-click, and
// works from the keyboard (arrow keys; Shift for bigger steps; Home/End for the limits).
const read = (k: string) => {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
};
const write = (k: string, v: string) => {
  try {
    localStorage.setItem(k, v);
  } catch {
    /* a width is not worth an error */
  }
};

export function Splitter(props: {
  /** CSS variable that holds the pane width, e.g. "--side-w". */
  cssVar: string;
  /** Which edge of the layout the pane sits on: dragging right grows a left pane and shrinks a right pane. */
  pane: "left" | "right";
  fallback: number;
  min: number;
  /** Largest width allowed right now (it can depend on the window). */
  max: () => number;
  label: string;
  className?: string;
}) {
  const { cssVar, pane, fallback, min, max, label } = props;
  const key = `enclave${cssVar}`;
  const clamp = (w: number) => Math.round(Math.max(min, Math.min(Math.max(min, max()), w)));
  const [w, setW] = useState(() => clamp(Number(read(key)) || fallback));
  const el = useRef<HTMLDivElement>(null);
  const apply = (next: number, save = false) => {
    const v = clamp(next);
    document.documentElement.style.setProperty(cssVar, `${v}px`);
    setW(v);
    if (save) write(key, String(v));
  };
  useEffect(() => {
    apply(w);
    // A smaller window can leave a saved width too wide; pull it back in.
    const fit = () => apply(Number(read(key)) || fallback);
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const sign = pane === "left" ? 1 : -1;
  return (
    <div
      ref={el}
      className={`splitter ${pane} ${props.className ?? ""}`}
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuemin={min}
      aria-valuemax={Math.max(min, max())}
      aria-valuenow={w}
      tabIndex={0}
      title="Drag to resize. Double-click to reset."
      onDoubleClick={() => apply(fallback, true)}
      onPointerDown={(e) => {
        e.preventDefault();
        const target = e.currentTarget;
        target.setPointerCapture(e.pointerId);
        target.classList.add("dragging");
        document.body.classList.add("resizing");
        const x0 = e.clientX;
        const w0 = w;
        let last = w0;
        const move = (ev: PointerEvent) => {
          last = clamp(w0 + sign * (ev.clientX - x0));
          apply(last);
        };
        const up = () => {
          target.classList.remove("dragging");
          document.body.classList.remove("resizing");
          target.removeEventListener("pointermove", move);
          target.removeEventListener("pointerup", up);
          target.removeEventListener("pointercancel", up);
          write(key, String(last));
        };
        target.addEventListener("pointermove", move);
        target.addEventListener("pointerup", up);
        target.addEventListener("pointercancel", up);
      }}
      onKeyDown={(e) => {
        const step = e.shiftKey ? 48 : 16;
        const grow = pane === "left" ? "ArrowRight" : "ArrowLeft";
        const shrink = pane === "left" ? "ArrowLeft" : "ArrowRight";
        if (e.key === grow) apply(w + step, true);
        else if (e.key === shrink) apply(w - step, true);
        else if (e.key === "Home") apply(min, true);
        else if (e.key === "End") apply(max(), true);
        else if (e.key === "Enter" || e.key === "Escape") apply(fallback, true);
        else return;
        e.preventDefault();
      }}
    />
  );
}
