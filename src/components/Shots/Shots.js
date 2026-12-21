// Pictures of the game: the board, and its Rules and Chats tabs.
import React from "react";
import "./Shots.css";
import Heading from "../Heading/Heading";
import Board from "../../res/shots/board.png";
import RulesTab from "../../res/shots/rules.png";
import ChatsTab from "../../res/shots/chats.png";

/** A picture of the game and what it shows: the board's is 1440 x 900, the two beside it, shown smaller, half that. */
function Shot({ src, alt, title, width, height, children }) {
  return (
    <figure className={"px-panel Shot"}>
      <img src={src} alt={alt} width={width} height={height} loading={"lazy"} />
      <figcaption>
        <b>{title}</b> {children}
      </figcaption>
    </figure>
  );
}

function Shots() {
  return (
    <section className={"Shots"} id={"see"} aria-label={"See it"}>
      <Heading icon={"stack"}>See it</Heading>
      <div className={"Shots_Grid"}>
        <Shot src={Board} alt={"The board of a game"} title={"The board."} width={"1440"} height={"900"}>
          Your deck and yard at the left, the stack at the right, your hand along the bottom.
        </Shot>
        <div className={"Shots_Side"}>
          <Shot src={RulesTab} alt={"The Rules tab, open in a game"} title={"The Rules tab."} width={"720"} height={"450"}>
            Search the rule book and the rituals during a game.
          </Shot>
          <Shot src={ChatsTab} alt={"The Chats tab, open in a game"} title={"The Chats tab."} width={"720"} height={"450"}>
            Friends and messages, with a notice when one comes in.
          </Shot>
        </div>
      </div>
    </section>
  );
}

export default Shots;
