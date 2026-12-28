// The literals of the package get their FQNs here (the literal files hold only their lists): their
// texts are under these FQNs, and they are `literal` stereotypes.
import { defineLiteral } from '@leyyo/core';
import { RecordConnectionScopeItems } from './store/record-connection-scope.ts';
import { StoreCapabilityModeItems } from './store/store-capability-mode.ts';
import { StoreDurabilityItems } from './store/store-durability.ts';
import { FQN } from './leyyo/namespace.ts';

defineLiteral(RecordConnectionScopeItems, FQN.of('RecordConnectionScope'));
defineLiteral(StoreCapabilityModeItems, FQN.of('StoreCapabilityMode'));
defineLiteral(StoreDurabilityItems, FQN.of('StoreDurability'));
