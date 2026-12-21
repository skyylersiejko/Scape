// The foot of the page: a strip of hills, the logo, how to get a paper copy, the Deck Proxy (the cards of Magic that
// stand in for Scape's, to play with before a copy comes), the kit and the version.
import React, { useEffect, useRef, useState } from "react";
import "./Foot.css";
import Logo from "../../res/Scape_logo.png";
import KitZip from "../../res/Scape_Kit.zip";
import { DECK_TO_MTG, PROXY_IMAGES } from "../HowTo/Rules";
import Dusk from "../Dusk/Dusk";
import Icon from "../Icon/Icon";

const PX = 4;

/** The hills: no moon, a few stars, the night ending in grass where the foot begins. */
function hills(box) {
  const cols = Math.ceil(box.clientWidth / PX), rows = Math.ceil(box.clientHeight / PX);
  return {
    cols, rows, px: PX, seed: 9, horizon: rows + 6, stars: Math.round(cols / 4),
    back: { base: rows - 4, amp: 10, f: 0.03 }, front: { base: rows - 1, amp: 4, f: 0.05 },
    trees: { back: Math.round(cols / 18), front: Math.round(cols / 26) },
  };
}

/** The list of the Deck Proxy, with the pictures of those cards on a second click. */
function DeckProxy() {
  const [pictures, setPictures] = useState(false);
  return (
    <>
      <h2 className={"px-head sky"}>Deck Proxy (MTG-to-Scape)</h2>
      <div className={"DeckProxy_In"}>
        <ul className={"DeckProxy_List"}>
          {DECK_TO_MTG.map((card) => (
            <li key={card}>{card}</li>
          ))}
        </ul>
        <button type={"button"} className={"px-btn ghost"} aria-expanded={pictures} onClick={() => setPictures(!pictures)}>
          {pictures ? "Hide Card Images" : "Show Card Images"}
        </button>
        {pictures && (
          <div className={"DeckProxy_Pictures"}>
            {PROXY_IMAGES.map((src, k) => (
              <img key={src} src={src} alt={`card-${k}`} loading={"lazy"} />
            ))}
          </div>
        )}
        <p className={"DeckProxy_Cost"}>Deck Cost: $3.28</p>
      </div>
    </>
  );
}

function Foot({ version }) {
  const [deck, setDeck] = useState(false);
  const opened = useRef(null);
  // The list opens under the foot's row: the page goes down to its start.
  useEffect(() => {
    if (deck && opened.current && opened.current.scrollIntoView) opened.current.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, [deck]);

  return (
    <footer className={"Foot"}>
      <div className={"Foot_Hills"}>
        <Dusk options={hills} />
      </div>
      <div className={"Foot_Ground"}>
        <div className={"wrap Foot_Row"}>
          <img className={"Foot_Logo"} src={Logo} alt={"Scape"} width={"128"} height={"128"} />
          <p className={"Foot_Words"}>
            The digital version of the game is out, and we keep working on it. Email us at{" "}
            <a className={"Foot_Mail"} href={"mailto:scapedcg@gmail.com"}>scapedcg@gmail.com</a> for a paper copy of Scape.
          </p>
          <div className={"Foot_Acts"}>
            <button
              type={"button"}
              className={"px-btn sky"}
              aria-expanded={deck}
              aria-controls={"deck-proxy"}
              onClick={() => setDeck(!deck)}
            >
              Deck Proxy
            </button>
            <a className={"Kit_Link"} href={KitZip} download={"Scape_Kit.zip"}>
              <Icon name={"book"} />
              Print-and-play kit (zip)
            </a>
            <p className={"Foot_Version"}>{version}</p>
          </div>
        </div>
        {deck && (
          <section className={"wrap Foot_Deck"} id={"deck-proxy"} ref={opened} aria-label={"Deck Proxy"}>
            <div className={"px-panel"}>
              <DeckProxy />
            </div>
          </section>
        )}
      </div>
    </footer>
  );
}

export default Foot;
