// Scape's website: one page in the game's style. At the top the dusk landscape with the logo, Play now and the
// downloads; then what Scape is, pictures of the game, how to play, the rituals and the cards; at the foot the paper
// copy, the Deck Proxy, the kit and the version.
import React, { useState } from "react";
import "./Main.css";
import Logo from "../../res/Scape_logo.png";
import Mark from "../../res/Scape_logo_noText.png";
import Dusk from "../Dusk/Dusk";
import BotDemoPromo from "../BotDemoPromo/BotDemoPromo";
import About from "../About/About";
import Shots from "../Shots/Shots";
import HowTo from "../HowTo/HowTo";
import Rituals from "../Rituals/Rituals";
import Cards from "../Cards/Cards";
import Foot from "../Foot/Foot";

// The site's version: release.sh finds this one line and writes each new version in it.
const VERSION = <span className={"Site_Version"}> version 1.3.1</span>;

const LINKS = [
  ["#about", "What is Scape?"],
  ["#how", "How to play"],
  ["#rituals", "Rituals"],
  ["#cards", "The cards"],
];

// One pixel of the landscape is four of the screen's.
const PX = 4;

/** The top's landscape: the sky behind the words without a star, the moon at the right, no tree under the logo. */
function sky(box) {
  const cols = Math.ceil(box.clientWidth / PX), rows = Math.ceil(box.clientHeight / PX), phone = box.clientWidth < 700;
  // The words' boxes in the canvas's pixels: it stands at the box's bottom, `lift` pixels higher than the box.
  const top = box.getBoundingClientRect().top, left = box.getBoundingClientRect().left, lift = rows * PX - box.clientHeight;
  const noStars = [...box.querySelectorAll(".Starless")].map((el) => {
    const r = el.getBoundingClientRect();
    return [Math.floor((r.left - left) / PX) - 3, Math.floor((r.top - top + lift) / PX) - 3, Math.ceil((r.right - left) / PX) + 3, Math.ceil((r.bottom - top + lift) / PX) + 3];
  });
  return {
    cols, rows, px: PX, seed: 5, horizon: rows - 12,
    moon: { x: Math.round(cols * (phone ? 0.87 : 0.8)), y: phone ? 27 : 34, r: phone ? 5 : 10 },
    stars: Math.round((cols * rows) / 240), noStars,
    far: { base: rows - 16, amp: 20, f: 0.028 }, back: { base: rows - 8, amp: 14, f: 0.021 }, front: { base: rows - 3, amp: 6, f: 0.04 },
    ground: 3, trees: { back: Math.round(cols / 20), front: Math.round(cols / 30) },
    clear: [Math.round(cols * 0.34), Math.round(cols * 0.64)],
  };
}

/** The menu of the page's parts. On a phone it folds behind one button. */
function Nav() {
  const [open, setOpen] = useState(false);
  return (
    <nav className={"Nav wrap"} aria-label={"The page"} onKeyDown={(e) => { if (e.key === "Escape") setOpen(false); }}>
      <a className={"Nav_Brand Starless"} href={"#top"}>
        <img src={Mark} alt={""} width={"32"} height={"32"} />
        SCAPE
      </a>
      <button
        type={"button"}
        className={"px-btn ghost Nav_Menu Starless"}
        aria-expanded={open}
        aria-controls={"nav-links"}
        onClick={() => setOpen(!open)}
      >
        Menu
      </button>
      <ul className={open ? "Nav_Links Starless open" : "Nav_Links Starless"} id={"nav-links"}>
        {LINKS.map(([href, words]) => (
          <li key={href}>
            <a href={href} onClick={() => setOpen(false)}>{words}</a>
          </li>
        ))}
      </ul>
    </nav>
  );
}

function Main() {
  return (
    <div className={"Main"}>
      <header className={"Hero"} id={"top"}>
        <Dusk options={sky} />
        <Nav />
        <div className={"Hero_In"}>
          <h1 className={"Hero_Logo"}>
            <img src={Logo} alt={"Scape"} width={"256"} height={"256"} />
          </h1>
          <p className={"Hero_Tagline Starless"}>
            A new card game; Scape brings all the best aspects of interaction within current TCG(s), but with a set-deck and more complex actions.
          </p>
          <BotDemoPromo version={VERSION} />
        </div>
      </header>
      <main className={"wrap"}>
        <About />
        <Shots />
        <HowTo />
        <Rituals />
        <Cards />
      </main>
      <Foot version={VERSION} />
    </div>
  );
}

export default Main;
