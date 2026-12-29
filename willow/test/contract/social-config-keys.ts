// The /config keys that the social rules and their clients read, as paths below /config, in the order
// of SOCIAL.md's table.
import { FEATURE_LIMITS, RATE_KINDS } from '../../src/net/social-contract';

export const SOCIAL_CONFIG_KEYS: readonly string[] = [
  'flags/chat', 'flags/chatRead', 'flags/dm', 'flags/challenge',
  ...RATE_KINDS.flatMap((kind) => FEATURE_LIMITS[kind].map((name) => `limits/${name}`)),
];
