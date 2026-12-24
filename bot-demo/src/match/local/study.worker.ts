// Willow's study of a game, off the page (studyRunner.ts): the input comes in, the lessons go back.
import { studyAll, type StudyInput } from '../../game/lineage/study';

self.onmessage = (event: MessageEvent<StudyInput>) => {
  self.postMessage(studyAll(event.data));
};
