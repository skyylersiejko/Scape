// The game's pixel icons that this site shows, by name. Their files in res/icons are made by the game's icon tool
// (bot-demo/tools/icons, `npm run icons` there), from the one source the game's own icons come from.
import React from "react";
import ancient from "../../res/icons/ancient.svg";
import arrow from "../../res/icons/arrow.svg";
import being from "../../res/icons/being.svg";
import book from "../../res/icons/book.svg";
import cancel from "../../res/icons/cancel.svg";
import deck from "../../res/icons/deck.svg";
import download from "../../res/icons/download.svg";
import flyer from "../../res/icons/flyer.svg";
import grow from "../../res/icons/grow.svg";
import ignite from "../../res/icons/ignite.svg";
import landscape from "../../res/icons/landscape.svg";
import play from "../../res/icons/play.svg";
import ritual from "../../res/icons/ritual.svg";
import search from "../../res/icons/search.svg";
import spell from "../../res/icons/spell.svg";
import spike from "../../res/icons/spike.svg";
import stack from "../../res/icons/stack.svg";

const ICONS = { ancient, arrow, being, book, cancel, deck, download, flyer, grow, ignite, landscape, play, ritual, search, spell, spike, stack };
const SIZES = { 16: "ico", 32: "ico x2", 48: "ico x3" };

/** The icon `name`, 16, 32 or 48 pixels. Beside words it is only seen; standing alone, `label` says what it is. */
function Icon({ name, size = 16, label = "" }) {
  return (
    <img
      className={SIZES[size]}
      src={ICONS[name]}
      width={size}
      height={size}
      alt={label}
      aria-hidden={label ? undefined : "true"}
      draggable={"false"}
    />
  );
}

export default Icon;
