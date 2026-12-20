// The film that shows how Scape is played.
import React from "react";
import YouTube from "react-youtube";
import "./Media.css";

// https://developers.google.com/youtube/player_parameters
const OPTIONS = { height: "auto", width: "auto", playerVars: { autoplay: 0 } };

function Media() {
  return (
    <div className="Media">
      <YouTube className="Introduction" videoId="C6AwN0yOx3Y" opts={OPTIONS} onReady={(e) => e.target.pauseVideo()} />
    </div>
  );
}

export default Media;
