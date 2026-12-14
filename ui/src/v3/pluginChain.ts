// One plugin chain, two homes: a track's rack or the master bus. The inspector's plugin
// rows and the row menu act on a chain through this table, so neither spells out the
// track command or its master twin. Every entry is an existing MoshOps command.
import type { V3PluginChain } from "./shellState";

/** The chain id the master bus goes by where a track id would be (panel view state, the
 *  reorder drag's source). Never sent to the engine: master commands take no track. */
export const MASTER_CHAIN_ID = "master";

export type ChainCall = readonly [command: string, args: Record<string, unknown>];

export interface ChainCommands {
  /** The track id, or MASTER_CHAIN_ID. */
  id: string;
  /** toIndex is where the plugin ends up once it has left its old slot. */
  reorder: (index: number, toIndex: number) => ChainCall;
  remove: (index: number) => ChainCall;
  bypass: (index: number, bypassed: boolean) => ChainCall;
  /** A normalised 0-1 value; one `gesture` id per drag makes the drag one undo step. */
  setParam: (index: number, paramIndex: number, value: number, gesture?: string) => ChainCall;
  openEditor: (index: number) => ChainCall;
  /** A plug-in in its own process (snapshot `sandbox`): start a new helper. */
  restart: (index: number) => ChainCall;
}

export function chainCommands(chain: V3PluginChain): ChainCommands {
  const g = (gesture?: string) => (gesture ? { gesture } : {});
  if (chain.kind === "master") {
    return {
      id: MASTER_CHAIN_ID,
      reorder: (index, toIndex) => ["reorder_master_plugin", { index, toIndex }],
      remove: (index) => ["remove_master_plugin", { index }],
      bypass: (index, bypassed) => ["bypass_master_plugin", { index, bypassed }],
      setParam: (index, paramIndex, value, gesture) => ["set_master_plugin_param", { index, paramIndex, value, ...g(gesture) }],
      openEditor: (index) => ["open_master_plugin_editor", { index }],
      restart: (index) => ["restart_master_plugin", { index }],
    };
  }
  const trackId = chain.trackId;
  return {
    id: trackId,
    reorder: (index, toIndex) => ["reorder_plugin", { trackId, index, toIndex }],
    remove: (index) => ["remove_plugin", { trackId, index }],
    bypass: (index, bypassed) => ["bypass_plugin", { trackId, index, bypassed }],
    setParam: (index, paramIndex, value, gesture) => ["set_plugin_param", { trackId, index, paramIndex, value, ...g(gesture) }],
    openEditor: (index) => ["open_plugin_editor", { trackId, index }],
    restart: (index) => ["restart_plugin", { trackId, index }],
  };
}
