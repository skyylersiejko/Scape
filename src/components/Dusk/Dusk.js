// A pixel landscape (paint.js) on a canvas that fills the box it stands in, from its bottom left corner. It is drawn
// again when that box changes size, and once the page's typefaces are in, since the words move then and the stars
// keep clear of them.
import React, { useEffect, useRef } from "react";
import dusk from "./paint";
import "./Dusk.css";

/** `options(box)` gives dusk's options for the box as it is now. */
function Dusk({ options }) {
  const canvas = useRef(null);

  useEffect(() => {
    const el = canvas.current;
    const box = el.parentElement;
    let frame = 0;
    let gone = false;
    const draw = () => {
      frame = 0;
      if (!gone && box.clientWidth > 0) dusk(el, options(box));
    };
    const soon = () => {
      if (!frame) frame = requestAnimationFrame(draw);
    };
    draw();
    const watch = typeof ResizeObserver === "function" ? new ResizeObserver(soon) : null;
    if (watch) watch.observe(box);
    else window.addEventListener("resize", soon);
    if (document.fonts) document.fonts.ready.then(soon);
    return () => {
      gone = true;
      if (watch) watch.disconnect();
      else window.removeEventListener("resize", soon);
      cancelAnimationFrame(frame);
    };
  }, [options]);

  return <canvas ref={canvas} className={"Dusk"} aria-hidden={"true"} />;
}

export default Dusk;
