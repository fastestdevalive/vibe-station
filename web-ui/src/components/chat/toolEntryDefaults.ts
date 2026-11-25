/** Default open state for a tool entry row inside a Rich Chat tool run. */
export function mutationEntryDefaultOpen(args: {
  compactToolBlocks: boolean;
  isBash: boolean;
  isReadOnly: boolean;
  isMutation: boolean;
}): boolean {
  const { compactToolBlocks, isBash, isReadOnly, isMutation } = args;
  if (isBash || isReadOnly) return false;
  if (!isMutation) return false;
  return !compactToolBlocks;
}