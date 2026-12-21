// The heading of a part of the page: its icon and words, and under them a row of blocks in the five colours of the card
// frames.
import React from "react";
import "./Heading.css";
import Icon from "../Icon/Icon";

const COLOURS = ["sage", "sky", "salmon", "lav", "gold"];

function Heading({ icon, children }) {
  return (
    <>
      <h2 className={"Heading"}>
        <Icon name={icon} size={32} />
        {children}
      </h2>
      <div className={"Heading_Blocks"} aria-hidden={"true"}>
        {COLOURS.map((colour) => (
          <i key={colour} style={{ background: `var(--${colour})` }} />
        ))}
      </div>
    </>
  );
}

export default Heading;
