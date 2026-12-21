import CardInfo from  '../../CardData';
import Scape_Back from '../../res/scape_back_logo.png'
// The rule book, word for word: one file that the game's Rules tab reads too (bot-demo/src/ui/rulesLookup.ts).
import rulebook from '../../rulebook.json';


const rules = {
  ...rulebook,

  CARDS: [
    CardInfo.nest_of_swarm.name+" (Ancient)" +" :: "+CardInfo.nest_of_swarm.text,
    CardInfo.misty_isle.name+" (Ancient)" +" :: " +CardInfo.misty_isle.text,
    CardInfo.smoldering_volcano.name+" (Ancient)" + " :: " + CardInfo.smoldering_volcano.text,
    CardInfo.cavern_of_the_see.name+" (Ancient)" + " :: " + CardInfo.cavern_of_the_see.text,
    CardInfo.field_of_imagination.name+" (Ancient)" + " :: "+ CardInfo.field_of_imagination.text,
    CardInfo.landscape.name+ " :: "+ CardInfo.landscape.text,
    CardInfo.spike.name + "(3)" + " :: " + CardInfo.spike.text,
    CardInfo.cancel.name + "(3)" + " :: " +CardInfo.cancel.text,
    CardInfo.ignite.name +"(1)"+ " :: " + CardInfo.ignite.text,
    CardInfo.grow.name + "(3)"+ " :: "+ CardInfo.grow.text,
    CardInfo.being_one.name+ "(1/1)" + " :: " + CardInfo.being_one.text,
    CardInfo.being_two.name+ "(2/2)" + " :: " + CardInfo.being_two.text,
    CardInfo.being_three.name + "(3/3)"+ " :: " + CardInfo.being_three.text,
    CardInfo.being_four.name + "(4/4)"+ " :: " + CardInfo.being_four.text ,
    CardInfo.being_five.name+ "(5/5)" + " :: " + CardInfo.being_five.text,
    CardInfo.being_flying.name+ "(2/3)" + " :: " + CardInfo.being_flying.text,
  ],
};

/** The cards of Magic that stand in for Scape's: the list behind the "Deck Proxy" button. */
export const DECK_TO_MTG = [
  "24X Forest *landscape",
  "4x Willow Elf or Fugitive Wizard (1/1)",
  "4x Cylian Elf (2/2)",
  "4x Centaur Courser (3/3)",
  "4x Rumbling Baloth (4/4)",
  "4x Hollowhenge Beast (5/5)",
  "4x Oko's Accomplices (2/3) *flyer",
  "4x Shock (1) *ignite",
  "4x Cancel (3)",
  "4x Natural Connection (3) *grow",
  "4x Flame Lash (4) *spike",
  "5X Ancients  *draw your own..."
];

/** The pictures of those cards, and the back of Scape's own. */
export const PROXY_IMAGES = [
  "https://gatherer.wizards.com/Handlers/Image.ashx?multiverseid=524956&type=card",
  "https://product-images.tcgplayer.com/fit-in/400x558/11041.jpg",
  "https://gatherer.wizards.com/Handlers/Image.ashx?multiverseid=174935&type=card",
  "https://gatherer.wizards.com/Handlers/Image.ashx?multiverseid=466922&type=card",
  "https://gatherer.wizards.com/Handlers/Image.ashx?multiverseid=489409&type=card",
  "https://gatherer.wizards.com/Handlers/Image.ashx?multiverseid=262868&type=card",
  "https://gatherer.wizards.com/Handlers/Image.ashx?multiverseid=475928&type=card",
  "https://gatherer.wizards.com/Handlers/Image.ashx?multiverseid=517594&type=card",
  "https://gatherer.wizards.com/Handlers/Image.ashx?multiverseid=485369&type=card",
  "https://gatherer.wizards.com/Handlers/Image.ashx?multiverseid=482812&type=card",
  "https://gatherer.wizards.com/Handlers/Image.ashx?multiverseid=489506&type=card",
  Scape_Back,
];

export default rules;
