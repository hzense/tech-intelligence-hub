const pair = /^(isolated-v1\/[0-9a-f]{32})->(isolated-v1\/[0-9a-f]{32})$/;

/** Null means strict version matching. An old pair cannot authorize a later release. */
export function importParserPredecessor(transition, targetVersion) {
  if (transition === undefined || transition === null || transition === '') return null;
  const match = typeof transition === 'string' ? pair.exec(transition) : null;
  if (!match || match[0] !== transition || match[1] === match[2])
    throw new Error('invalid_parser_transition');
  return match[2] === targetVersion ? match[1] : null;
}
