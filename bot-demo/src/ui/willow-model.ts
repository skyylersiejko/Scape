// What Willow has learned, as a file to save and to load, and her start from nothing. The start page
// and a game's settings both offer it; each says in its own words how a file went.

import type { WillowAI } from '../game/ai';
import type { GameQuestion } from './CardActionSheet';
import { download } from './download';

export function saveModel(ai: WillowAI): void {
  download(`willow-model-${Date.now()}.json`, ai.exportModel(), 'application/json');
}

/** Has the player choose a file. `then` hears whether it was a model; if not, Willow keeps the one she had. */
export function loadModel(ai: WillowAI, then: (loaded: boolean) => void): void {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.json';
  input.onchange = () => {
    const file = input.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => then(ai.importModel(reader.result as string));
    reader.readAsText(file);
  };
  input.click();
}

/** The question before Willow forgets it all. `then` follows a yes. */
export function resetQuestion(ai: WillowAI, then: () => void): GameQuestion {
  return {
    title: 'Reset all Willow learning data?',
    body: 'This cannot be undone.',
    confirm: 'Reset',
    onConfirm: () => {
      ai.resetModel();
      then();
    },
  };
}
