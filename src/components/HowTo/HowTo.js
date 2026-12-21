// How to play: the rule book, word for word (Rules.js: rulebook.json, which the game's Rules tab reads too, and the
// cards), with a search and a key for each of its parts; beside it the video and the words of the game.
import React, { useState } from "react";
import rules from "./Rules";
import "./HowTo.css";
import Heading from "../Heading/Heading";
import Icon from "../Icon/Icon";
import Media from "../Media/Media";

const SECTIONS = Object.keys(rules);
const COLOURS = ["sage", "sky", "salmon", "lav", "gold"];
/** The parts open at first; the others are a click away. */
const FIRST_OPEN = SECTIONS.slice(0, 2);

const TERMS = [
  ["Exhaust", "Tap"],
  ["Harvested", "Sac or use"],
  ["Ritual", "sequence of actions that must occur to create an event"],
  ["Being", "creature"],
  ["Ancient", "Commander"],
  ["Will-Power (WP)", "life"],
  ["Landscape", "basic land"],
  ["Replenish", "untap and upkeep"],
  ["Yard", "discard pile"],
  ["Recycle", "shuffle your hand into your deck and draw that many cards."],
  ["/", "add to the stack or play card with forward order"],
];

const titleOf = (section) => section.replace(/_/g, " ");

/** The words of a search, in small letters. */
const wordsOf = (query) => query.toLowerCase().split(/\s+/).filter(Boolean);

/** `text` with each of `words` in it marked, case aside, as the game's Rules tab marks them. */
function marked(text, words) {
  const lower = text.toLowerCase();
  // A letter whose small one is longer would put the marks beside their words.
  if (words.length === 0 || lower.length !== text.length) return text;
  const hit = new Array(text.length).fill(false);
  for (const w of words) for (let at = lower.indexOf(w); at !== -1; at = lower.indexOf(w, at + 1)) hit.fill(true, at, at + w.length);
  const pieces = [];
  for (let start = 0, end = 1; end <= text.length; end++) {
    if (end < text.length && hit[end] === hit[start]) continue;
    const piece = text.slice(start, end);
    pieces.push(hit[start] ? <mark key={start}>{piece}</mark> : piece);
    start = end;
  }
  return pieces;
}

/** "1 rule", "7 rules"; the cards' part counts cards. */
function counted(section, n) {
  const [one, many] = section === "CARDS" ? ["card", "cards"] : ["rule", "rules"];
  return `${n} ${n === 1 ? one : many}`;
}

function HowTo() {
  const [open, setOpen] = useState(() => new Set(FIRST_OPEN));
  const [query, setQuery] = useState("");
  const words = wordsOf(query);
  const searching = words.length > 0;
  // Each part's lines with their places, those with every word of the search in them while there is one.
  const found = {};
  for (const section of SECTIONS) {
    found[section] = rules[section].map((line, i) => [line, i]).filter(([line]) => words.every((w) => line.toLowerCase().includes(w)));
  }
  const shown = SECTIONS.filter((section) => (searching ? found[section].length > 0 : open.has(section)));
  const total = SECTIONS.reduce((n, section) => n + found[section].length, 0);
  const toggle = (section) => setOpen((was) => {
    const now = new Set(was);
    if (now.has(section)) now.delete(section);
    else now.add(section);
    return now;
  });

  return (
    <section className={"HowTo"} id={"how"} aria-label={"How to play"}>
      <Heading icon={"book"}>How to play</Heading>
      <p className={"Lead"}>(assumes familiarity with other TCGs)</p>
      <div className={"HowTo_Two"}>
        <div>
          <label className={"px-input HowTo_Search"}>
            <Icon name={"search"} />
            <span className={"unseen"}>Search the rule book</span>
            <input
              type={"search"}
              value={query}
              placeholder={"Search the rule book: rules, rituals, cards"}
              onChange={(e) => setQuery(e.target.value)}
            />
          </label>
          {/* While there is a search, it says what is shown, and each key how many of its part's lines have its words. */}
          <div className={"HowTo_Chips"} role={"group"} aria-label={"The parts of the rule book"}>
            {SECTIONS.map((section) => (
              <button
                key={section}
                type={"button"}
                className={"chip"}
                aria-pressed={!searching && open.has(section)}
                disabled={searching}
                onClick={() => toggle(section)}
              >
                {titleOf(section)}
                {searching ? ` · ${found[section].length}` : ""}
              </button>
            ))}
          </div>
          <p className={"unseen"} aria-live={"polite"}>
            {searching ? `${total} ${total === 1 ? "line" : "lines"} of the rule book with these words.` : ""}
          </p>
          <div className={"HowTo_Rules"}>
            {shown.map((section) => {
              const colour = COLOURS[SECTIONS.indexOf(section) % COLOURS.length];
              const lines = searching ? found[section] : rules[section].map((line, i) => [line, i]);
              const all = rules[section].length;
              return (
                <div key={section} className={"px-panel"}>
                  <h3 className={`px-head ${colour}`}>
                    {titleOf(section)}
                    <span className={"right"}>{searching ? `${lines.length} of ${all}` : counted(section, all)}</span>
                  </h3>
                  <ul style={{ "--b": `var(--${colour})` }}>
                    {lines.map(([line, i]) => (
                      <li key={i}>{marked(line, words)}</li>
                    ))}
                  </ul>
                </div>
              );
            })}
            {searching && total === 0 && <p className={"HowTo_None"}>Nothing in the rule book has all of these words.</p>}
          </div>
        </div>
        <div className={"HowTo_Side"}>
          <div className={"px-panel"}>
            <h3 className={"px-head salmon"}>How To Play Scape (Beginner - Intermediate)</h3>
            <Media />
          </div>
          <p className={"px-panel HowTo_Inside"}>
            <Icon name={"book"} size={32} />
            The same rule book is inside the game: the Rules tab.
          </p>
          <div className={"px-panel"}>
            <h3 className={"px-head lav"}>Terminology</h3>
            <ul className={"HowTo_Terms"}>
              {TERMS.map(([term, def]) => (
                <li key={term}>
                  <strong>{term}:</strong> {def}
                </li>
              ))}
            </ul>
          </div>
        </div>
      </div>
    </section>
  );
}

export default HowTo;
