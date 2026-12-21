// The film that shows how Scape is played. Until it is asked for, a play button stands in its place, so the page asks
// nothing of YouTube before then.
import React, { useState } from "react";
import YouTube from "react-youtube";
import "./Media.css";
import Icon from "../Icon/Icon";

const VIDEO = "C6AwN0yOx3Y";
// https://developers.google.com/youtube/player_parameters
const OPTIONS = { width: "100%", height: "100%", playerVars: { autoplay: 1 } };

function Media() {
  const [playing, setPlaying] = useState(false);
  return (
    <div className={"Media"}>
      {playing ? (
        <YouTube containerClassName={"Media_Player"} videoId={VIDEO} opts={OPTIONS} />
      ) : (
        <button type={"button"} className={"Media_Start"} onClick={() => setPlaying(true)}>
          <span className={"Media_Plate"}>
            <Icon name={"play"} size={48} />
          </span>
          <span className={"unseen"}>Play the video: How To Play Scape (Beginner - Intermediate)</span>
        </button>
      )}
    </div>
  );
}

export default Media;
