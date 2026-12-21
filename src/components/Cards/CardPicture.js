// A card's picture, cut to the card. The picture files are 512 x 512, eight of their pixels to one of the art's, and the
// card is 41 x 58 art pixels, 11 from the left and 3 from the top. CSS sets --k, how many screen pixels one art pixel
// takes (CardPicture.css), so every art pixel stays square.
import React from "react";
import "./CardPicture.css";
import Back from "../../res/scape_back_logo.png";

function CardPicture({ card, className = "" }) {
  return (
    <span className={`Card_Picture ${className}`}>
      <img
        src={card.image}
        alt={card.name}
        title={card.name}
        width={"512"}
        height={"512"}
        loading={"lazy"}
        onError={(e) => { e.target.src = Back; }}
      />
    </span>
  );
}

export default CardPicture;
