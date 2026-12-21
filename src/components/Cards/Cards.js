// The cards: every card of the game with its picture, what it is, how many the deck holds, and all it says, with keys
// that show one kind of card at a time.
import React, { useState } from "react";
import "./Cards.css";
import CardData from "../../CardData";
import Heading from "../Heading/Heading";
import Icon from "../Icon/Icon";
import CardPicture from "./CardPicture";

const CARDS = Object.values(CardData);
const KINDS = ["Ancient", "Being", "Spell", "Landscape"];

/** What each kind of card can do. */
function Abilities({ card }) {
  if (card.type === "Being") return <><li>Nourish</li><li>Cultivate</li></>;
  if (card.type === "Ancient") return <li>Sacrifice any time to use the ancient ability. Then, remove the ancient from the game.</li>;
  if (card.type === "Spell") return <><li>Cast a spell anytime</li><li>Study</li></>;
  if (card.type === "Landscape") return <li>Evolve</li>;
  return null;
}

function Tile({ card }) {
  return (
    <article className={"px-panel Tile"}>
      <div className={"Tile_Mat"}>
        <CardPicture card={card} />
      </div>
      <div className={"Tile_Info"}>
        <h3 className={"Tile_Name"}>{card.name}</h3>
        <p className={"Tile_Type"}>
          <Icon name={card.type.toLowerCase()} />
          {card.type}
          {card.type === "Being" ? ` · ${card.power}/${card.defense}` : ""}
          <span className={"Tile_Count"}>X{card.amount}</span>
        </p>
        <p className={"Tile_Rules"}>@{card.rules_name}</p>
        <p className={"Tile_Text"}>{card.text}</p>
        <ul className={"Tile_Abilities"}>
          <Abilities card={card} />
        </ul>
      </div>
    </article>
  );
}

function Cards() {
  const [kind, setKind] = useState("");
  const keys = [["", `All · ${CARDS.length}`], ...KINDS.map((k) => [k, `${k}s · ${CARDS.filter((card) => card.type === k).length}`])];
  return (
    <section className={"Cards"} id={"cards"} aria-label={"The cards"}>
      <Heading icon={"deck"}>The cards</Heading>
      <div className={"Cards_Keys"} role={"group"} aria-label={"Show"}>
        {keys.map(([k, words]) => (
          <button key={words} type={"button"} className={"chip"} aria-pressed={kind === k} onClick={() => setKind(k)}>
            {words}
          </button>
        ))}
      </div>
      <div className={"Cards_Gallery"}>
        {CARDS.filter((card) => !kind || card.type === kind).map((card) => (
          <Tile key={card.rules_name} card={card} />
        ))}
      </div>
    </section>
  );
}

export default Cards;
