// The rituals as recipes: the cards that make each one, and its line of the rule book, word for word. rituals.json is the
// list of the game's Rules tab, in its order (bot-demo/test/ui/site-rituals.test.ts checks that it still is).
import React from "react";
import "./Rituals.css";
import rulebook from "../../rulebook.json";
import RITUALS from "./rituals.json";
import Heading from "../Heading/Heading";
import Icon from "../Icon/Icon";

/** A ritual's bar takes the colour of its kind: the first word of what it is. */
const COLOURS = { Action: "gold", Stack: "sky", Player: "lav", Ritual: "sage" };

/** The cards in their order: "+" between two, "or" between two that can stand for each other. */
function Recipe({ recipe }) {
  return (
    <div className={"Recipe"}>
      {recipe.map((card, i) => {
        if (card === "or") return null;
        // The sign before a card goes to the next row with it.
        const sign = i === 0 ? null : recipe[i - 1] === "or" ? <span className={"Recipe_Or"}>or</span> : <span className={"Recipe_Plus"}>+</span>;
        return (
          <span key={i} className={"Recipe_Step"}>
            {sign}
            <span className={"Recipe_Card"}>
              <span className={"Recipe_Tile"}>
                <Icon name={card.icon} size={32} />
              </span>
              <span>{card.words}</span>
            </span>
          </span>
        );
      })}
    </div>
  );
}

function Rituals() {
  return (
    <section className={"Rituals"} id={"rituals"} aria-label={"Rituals"}>
      <Heading icon={"ritual"}>Rituals</Heading>
      <p className={"Lead"}>{rulebook.RITUAL[0]}</p>
      <div className={"Rituals_Grid"}>
        {RITUALS.map(({ name, meta, line, recipe }) => (
          <article key={name} className={"px-panel Ritual"}>
            <h3 className={`px-head big ${COLOURS[meta.split(" ")[0]] || "sage"}`}>
              <Icon name={"ritual"} />
              {name}
            </h3>
            <p className={"Ritual_Kind"}>{meta}</p>
            {recipe.length > 0 && <Recipe recipe={recipe} />}
            <p className={"Ritual_Line"}>
              <Icon name={"arrow"} />
              <span>{rulebook[line[0]][line[1]]}</span>
            </p>
          </article>
        ))}
      </div>
    </section>
  );
}

export default Rituals;
