import React from "react";
import "./PlayPromo.css";
import Icon from "../Icon/Icon";
import KitZip from "../../res/Scape_Kit.zip";

const DEFAULT_DEMO_URL = "/willow/";

/**
 * Version of the *published desktop installers*.
 *
 * This tracks the newest GitHub Release that actually has assets attached, which is
 * not necessarily the site version — the website can ship ahead of an installer
 * build. Pointing these links at a version whose DMG/EXE has not been built and
 * uploaded would 404 for anyone who clicked them.
 *
 * When new installers are released, bump this one constant.
 */
const INSTALLER_VERSION = "1.5.3";
const RELEASE_BASE = `https://github.com/skyylersiejko/Scape/releases/download/v${INSTALLER_VERSION}`;
const MAC_URL = `${RELEASE_BASE}/Scape-${INSTALLER_VERSION}-mac.dmg`;
const WIN_URL = `${RELEASE_BASE}/Scape-Setup-${INSTALLER_VERSION}-win.exe`;

/** Play now, the downloads, the version and the kit, at the top of the page. */
function PlayPromo({ version }) {
  const demoUrl = process.env.REACT_APP_WILLOW_URL || DEFAULT_DEMO_URL;

  return (
    <div className={"PlayPromo"}>
      {/* The neon edge is on a box around the button: it stays square round the button's notched corners. */}
      <span className={"PlayPromo_Play Starless"}>
        <a className={"px-btn big gold"} href={demoUrl} target={"_blank"} rel={"noopener noreferrer"}>
          <Icon name={"play"} />
          Play now
        </a>
      </span>

      <div className={"PlayPromo_Downloads Starless"}>
        <a className={"px-btn ghost"} href={MAC_URL} target={"_blank"} rel={"noopener noreferrer"}>
          <Icon name={"download"} />
          Download for Mac
        </a>
        <a className={"px-btn ghost"} href={WIN_URL} target={"_blank"} rel={"noopener noreferrer"}>
          <Icon name={"download"} />
          Download for Windows
        </a>
      </div>
      <p className={"PlayPromo_Note Starless"}>Once installed, the app keeps itself up to date.</p>

      <p className={"PlayPromo_Version Starless"}>{version}</p>

      {/* To play at a table: the rule book and every card, to print. */}
      <a className={"Kit_Link Starless"} href={KitZip} download={"Scape_Kit.zip"}>
        <Icon name={"book"} />
        Print-and-play kit: rule book and cards (zip)
      </a>
    </div>
  );
}

export default PlayPromo;
