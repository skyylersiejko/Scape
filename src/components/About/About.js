// What Scape is and why it was made, in the owner's words, with the five Ancients and the quote.
import React from "react";
import "./About.css";
import CardData from "../../CardData";
import CardPicture from "../Cards/CardPicture";

const ANCIENTS = Object.values(CardData).filter((card) => card.type === "Ancient");

function About() {
  return (
    <section className={"About"} id={"about"} aria-label={"What is Scape?"}>
      <div className={"About_Two"}>
        <article className={"px-panel"}>
          <h2 className={"px-head big sage"}>What is Scape?</h2>
          <div className={"About_Text"}>
            <p>
              A new card game; Scape brings all the best aspects of interaction within current TCG(s), but with a set-deck and
              more complex actions. Both Players start with the same deck ("think Chess"); it's optimized for better game
              theory/play. Instead of the cards telling you what action to take, the player must utilize their Will-Power as a
              resource and cast spells to perform rituals that help build towards your victory. Scape is designed for a high
              competitive ceiling with a low learning floor. With Six ways to achieve victory, it is up to the player to decide
              their fate. Which Ancient will you choose to support?
            </p>
          </div>
          <div className={"About_Ancients"}>
            <h3 className={"About_Cap"}>The five Ancients</h3>
            <div className={"About_Row"}>
              {ANCIENTS.map((card) => (
                <CardPicture key={card.rules_name} card={card} className={"small"} />
              ))}
            </div>
          </div>
        </article>
        <article className={"px-panel"}>
          <h2 className={"px-head big sky"}>Why was Scape Created?</h2>
          <div className={"About_Text"}>
            <p>
              Scape is different. It's Free to build and play. Scape was created because we feel like other TCG(s) are
              becoming too unstable and bloated. Most TCG(s) are just too large by way of change due to market driven goals.
              We wanted to rebuild an engine that was hyper competitive and could support complex, but fair gameplay without
              the need for a pay wall.
            </p>
            <p>
              As we play-tested this game we realized just how much more efficient, complex, and overall fun Scape started
              to become. We found ourselves wanting to play Scape more than other TCG(s). Another incredible aspect of Scape
              is that, while the deck doesn't change, the rituals and actions do. In other words: we will release new rituals
              to perform in the game as the development of the game progresses. Instead of having a prerelease weekend for
              new cards; we will have release events for new Rituals. we see Ritual based gameplay as the next evolution of
              competitive card games.
            </p>
            <p>
              The Scape engine is more focused on competition gameplay and is built to support a tournament enviroment.
              There is a digital version now: play it on a computer, in your browser or with the app for Mac and Windows.
            </p>
          </div>
        </article>
      </div>
      <blockquote className={"About_Quote"}>
        "I liked the core engine of Magic, but was tired of seeing the massive amount of capitalism canabalise the games integrity."
      </blockquote>
    </section>
  );
}

export default About;
